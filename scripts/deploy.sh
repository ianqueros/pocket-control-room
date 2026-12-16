#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

if (( $# > 1 )) || [[ $# == 1 && $1 != test-alert ]]; then
  printf 'Usage: %s [test-alert]\n' "$0" >&2
  exit 2
fi

config_dir="$HOME/.config/pocket"
mkdir -p -- "$config_dir"
if [[ -L "$config_dir" || ! -O "$config_dir" || $(stat -c %a -- "$config_dir") != 700 ]]; then
  printf 'Pocket requires an owner-only directory (mode 0700): %s\n' "$config_dir" >&2
  exit 1
fi

require_secret_file() {
  local path="$config_dir/$1"
  if [[ -L "$path" || ! -f "$path" || ! -O "$path" || $(stat -c %a -- "$path") != 600 ]]; then
    printf 'Pocket requires an owner-only secret file (mode 0600): %s\n' "$path" >&2
    return 1
  fi
}

read_secret() {
  local name="$1" path="$config_dir/$1" tmp value
  if [[ ! -e "$path" && ! -L "$path" ]]; then
    (
      tmp=$(mktemp -- "$config_dir/.$name.XXXXXX")
      trap 'rm -f -- "$tmp"' EXIT
      openssl rand -hex 32 > "$tmp"
      ln -T -- "$tmp" "$path"
    )
  fi
  require_secret_file "$name"
  value=$(<"$path")
  if [[ -z "$value" || "$value" == *$'\n'* ]]; then
    printf 'Pocket requires a nonempty, single-line secret in %s\n' "$path" >&2
    return 1
  fi
  printf '%s' "$value"
}

POCKET_DB_PASSWORD=$(read_secret db-password)
POCKET_WORKER_TOKEN=$(read_secret worker-token)
for name in telegram_bot_token telegram_chat_id resend_api_key; do
  require_secret_file "$name"
done
export POCKET_CONFIG_DIR="$config_dir" POCKET_CONFIG_UID="$(id -u)" POCKET_CONFIG_GID="$(id -g)"
POCKET_OWNER_LOGIN=$(tailscale status --json | jq -er '.Self.UserID as $id | .User[($id | tostring)].LoginName | strings | select(length > 0)')
export POCKET_DB_PASSWORD POCKET_OWNER_LOGIN POCKET_WORKER_TOKEN
export POCKET_TASKS_DIR="${POCKET_TASKS_DIR:?set POCKET_TASKS_DIR to the task tree}"
export POCKET_MANIFEST_DIR="${POCKET_MANIFEST_DIR:?set POCKET_MANIFEST_DIR to the deployed files manifest directory}"
export POCKET_CHECKS_FILE="${POCKET_CHECKS_FILE:-$PWD/checks.yaml}"
checks_hash=$(sha256sum < "$POCKET_CHECKS_FILE")
export POCKET_CHECKS_REVISION="${checks_hash%% *}"
[[ -f alerts.json ]] || { printf 'Copy alerts.example.json to alerts.json and edit it\n' >&2; exit 1; }
alerts_hash=$(sha256sum < alerts.json)
export POCKET_ALERTS_REVISION="${alerts_hash%% *}"
hashes_file="$config_dir/report-token-hashes.json"
if [[ ! -e "$hashes_file" && ! -L "$hashes_file" ]]; then
  (set -o noclobber; printf '{}\n' > "$hashes_file")
fi
require_secret_file report-token-hashes.json
reports_hash=$(sha256sum < "$hashes_file")
export POCKET_REPORT_HASHES_REVISION="${reports_hash%% *}"
if [[ ${1:-} == test-alert ]]; then
  exec docker compose exec -T server pocket test-alert
fi
require_secret_file collector-key
compose=(-f compose.yaml)
socket="$HOME/.local/state/pocket-agents/agents.sock"
if [[ -S "$socket" && ! -L "$socket" && -O "$socket" ]]; then
  # A restarted Agents service creates a new inode. Refresh the file bind on redeploy.
  POCKET_AGENTS_SOCKET_ID=$(stat -c '%d:%i' -- "$socket")
  export POCKET_AGENTS_SOCKET_ID
  compose+=(-f compose.agents.yaml)
else
  printf 'No owner Agents socket. Public Agents access will be unavailable.\n' >&2
fi
exec docker compose "${compose[@]}" up -d --build
