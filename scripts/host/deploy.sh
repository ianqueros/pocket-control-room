#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."

if (( $# > 1 )) || [[ $# == 1 && $1 != test-alert ]]; then
  printf 'Usage: %s [test-alert]\n' "$0" >&2
  exit 2
fi

require_version() {
  local name="$1" minimum="$2" version
  shift 2
  if ! version=$("$@" 2>/dev/null) || [[ -z "$version" ]]; then
    printf 'Pocket requires %s %s or newer; could not read its version. Check that Docker is installed and running.\n' \
      "$name" "$minimum" >&2
    return 1
  fi
  if [[ ! "$version" =~ ^v?([0-9]+\.[0-9]+(\.[0-9]+)?) ]] ||
    [[ $(printf '%s\n%s\n' "${BASH_REMATCH[1]}" "$minimum" | sort -V | head -n 1) != "$minimum" ]]; then
    printf 'Pocket requires %s %s or newer (found %s).\n' "$name" "$minimum" "$version" >&2
    return 1
  fi
}

require_version "Docker Engine" 28.0 docker version --format '{{.Server.Version}}'
require_version "Docker Compose" 2.33.1 docker compose version --short

config_dir="$HOME/.config/pocket"
mkdir -p -- "$config_dir"
if [[ -L "$config_dir" || ! -O "$config_dir" || $(stat -c %a -- "$config_dir") != 700 ]]; then
  printf 'Pocket requires an owner-only directory (mode 0700): %s\n' "$config_dir" >&2
  exit 1
fi

require_owner_file() {
  local path="$1" label="$2"
  if [[ -L "$path" || ! -f "$path" || ! -O "$path" || $(stat -c %a -- "$path") != 600 ]]; then
    printf 'Pocket requires an owner-only file (mode 0600) for %s.\n' "$label" >&2
    return 1
  fi
}

external_file() {
  local path="$1" label="$2" resolved
  require_owner_file "$path" "$label" || return
  if [[ "$path" != /* ]] || ! resolved=$(realpath -e -- "$path") ||
    [[ "$resolved" == "$PWD/"* ]]; then
    printf '%s must be an absolute path outside the repository.\n' "$label" >&2
    return 1
  fi
  printf '%s' "$resolved"
}

ensure_secret_file() {
  local name="$1" path="$config_dir/$1" tmp
  if [[ ! -e "$path" && ! -L "$path" ]]; then
    (
      tmp=$(mktemp -- "$config_dir/.$name.XXXXXX") || exit
      trap 'rm -f -- "$tmp"' EXIT
      openssl rand -hex 32 > "$tmp" && ln -T -- "$tmp" "$path"
    ) || return
  fi
  require_owner_file "$path" "$name"
}

read_secret() {
  local name="$1" path="$config_dir/$1" value
  require_owner_file "$path" "$name" || return
  value=$(<"$path")
  if [[ -z "$value" || "$value" == *$'\n'* ]]; then
    printf 'Pocket requires a nonempty, single-line secret for %s.\n' "$name" >&2
    return 1
  fi
  printf '%s' "$value"
}

: "${POCKET_OWNER_LOGIN:?set the expected Tailscale login}"
: "${POCKET_PUBLIC_ORIGIN:?set the public HTTPS origin}"
: "${POCKET_PRIVATE_ORIGIN:?set the private HTTPS origin}"
if [[ "$POCKET_PUBLIC_ORIGIN" != https://* || "$POCKET_PRIVATE_ORIGIN" != https://* ]]; then
  printf 'Pocket deployment origins must use HTTPS.\n' >&2
  exit 1
fi
if ! login=$(tailscale status --json 2>/dev/null |
  jq -er '.Self.UserID as $id | .User[($id | tostring)].LoginName | strings | select(length > 0)' 2>/dev/null) ||
  [[ "$login" != "$POCKET_OWNER_LOGIN" ]]; then
  printf 'The Tailscale login does not match POCKET_OWNER_LOGIN or is unavailable.\n' >&2
  exit 1
fi

POCKET_DB_PASSWORD=$(read_secret db-password)
POCKET_WORKER_TOKEN=$(read_secret worker-token)
for name in telegram_bot_token telegram_chat_id resend_api_key report-token-hashes.json; do
  require_owner_file "$config_dir/$name" "$name"
done
if ! jq -es 'length == 1 and (.[0] | type == "object" and length > 0)' \
  "$config_dir/report-token-hashes.json" >/dev/null 2>&1; then
  printf 'Pocket requires a nonempty report-token-hashes.json object.\n' >&2
  exit 1
fi

POCKET_CHECKS_FILE=$(external_file "${POCKET_CHECKS_FILE:?set the checks JSON path}" POCKET_CHECKS_FILE)
POCKET_ALERTS_SOURCE=$(external_file "${POCKET_ALERTS_SOURCE:?set the alerts JSON path}" POCKET_ALERTS_SOURCE)
POCKET_COLLECTOR_KEY_FILE=$(external_file "${POCKET_COLLECTOR_KEY_FILE:?set the existing collector SSH key path}" POCKET_COLLECTOR_KEY_FILE)
[[ -s "$POCKET_COLLECTOR_KEY_FILE" ]] || { printf 'The collector SSH key is empty.\n' >&2; exit 1; }

ensure_secret_file gateway-proof
gateway_hash=$(sha256sum < "$config_dir/gateway-proof")
checks_hash=$(sha256sum < "$POCKET_CHECKS_FILE")
alerts_hash=$(sha256sum < "$POCKET_ALERTS_SOURCE")
reports_hash=$(sha256sum < "$config_dir/report-token-hashes.json")
export POCKET_GATEWAY_PROOF_REVISION="${gateway_hash%% *}" POCKET_CHECKS_REVISION="${checks_hash%% *}"
export POCKET_ALERTS_REVISION="${alerts_hash%% *}" POCKET_REPORT_HASHES_REVISION="${reports_hash%% *}"
POCKET_CONFIG_UID=$(id -u)
POCKET_CONFIG_GID=$(id -g)
export POCKET_CONFIG_DIR="$config_dir" POCKET_CONFIG_UID POCKET_CONFIG_GID
export POCKET_DB_PASSWORD POCKET_WORKER_TOKEN POCKET_OWNER_LOGIN POCKET_PUBLIC_ORIGIN POCKET_PRIVATE_ORIGIN
export POCKET_CHECKS_FILE POCKET_ALERTS_SOURCE POCKET_COLLECTOR_KEY_FILE
export POCKET_TASKS_DIR="${POCKET_TASKS_DIR:?set POCKET_TASKS_DIR to the task tree}"
export POCKET_MANIFEST_DIR="${POCKET_MANIFEST_DIR:?set POCKET_MANIFEST_DIR to the deployed files manifest directory}"

compose=(-f compose.yaml)
assets="$config_dir/assets"
if [[ -e "$assets" || -L "$assets" ]]; then
  if [[ -L "$assets" || ! -d "$assets" || ! -O "$assets" || $(stat -c %a -- "$assets") != 700 ]]; then
    printf 'Pocket requires an owner-only assets directory (mode 0700).\n' >&2
    exit 1
  fi
  export POCKET_GROUP_ASSETS_DIR="$assets"
  compose+=(-f compose.assets.yaml)
fi
usage="$config_dir/subscription-usage"
if [[ -e "$usage" || -L "$usage" ]]; then
  if [[ -L "$usage" || ! -d "$usage" || ! -O "$usage" || $(stat -c %a -- "$usage") != 700 ]]; then
    printf 'Pocket requires an owner-only subscription usage directory (mode 0700).\n' >&2
    exit 1
  fi
  export POCKET_SUBSCRIPTION_USAGE_SOURCE="$usage"
  compose+=(-f compose.subscription-usage.yaml)
fi
socket="$HOME/.local/state/pocket-agents/agents.sock"
if [[ -S "$socket" && ! -L "$socket" && -O "$socket" ]]; then
  # A restarted Agents service creates a new inode. Refresh the file bind on redeploy.
  POCKET_AGENTS_SOCKET_ID=$(stat -c '%d:%i' -- "$socket")
  export POCKET_AGENTS_SOCKET_ID
  compose+=(-f compose.agents.yaml)
else
  printf 'No owner Agents socket. Public Agents access will be unavailable.\n' >&2
fi
if [[ ${1:-} == test-alert ]]; then
  exec docker compose "${compose[@]}" exec -T server pocket test-alert
fi
docker compose "${compose[@]}" build
docker compose "${compose[@]}" run --rm --no-deps -T server pocket validate-config
exec docker compose "${compose[@]}" up -d --no-build
