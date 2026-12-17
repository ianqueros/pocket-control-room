#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

if (( $# > 1 )) || [[ $# == 1 && $1 != --remove ]]; then
  printf 'Usage: %s [--remove]\n' "$0" >&2
  exit 2
fi
if (( EUID == 0 )); then
  printf 'Run this installer as the homelab user, without sudo.\n' >&2
  exit 1
fi

unit=pocket-agents.service
unit_path="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$unit"
binary="$HOME/.local/bin/pocket-agents"
config_dir="$HOME/.config/pocket-agents"
env_file="$config_dir/env"
key_hash="$config_dir/key-hash"
serve_target="unix:$HOME/.local/state/pocket-agents/agents.sock"
extension_dir="$HOME/.omp/agent/extensions"
extension_target="$extension_dir/pocket-agents-draft.ts"
extension_marker='// POCKET_AGENTS_DRAFT_EXTENSION=1'

# Only a file this installer wrote carries the marker; never replace or remove anything else.
managed_extension() {
  [[ -f $extension_target && ! -L $extension_target ]] \
    && head -n 3 -- "$extension_target" | grep -Fxq -- "$extension_marker"
}

remove_serve_mount() {
  local hosts dns_name
  # Only top-level Web contains the background handlers for this node.
  hosts=$(tailscale serve status --json | jq -r --arg target "$serve_target" '
    select(.TCP["8443"].HTTP != true) | (.Web // {}) | to_entries[]
    | select(.key | endswith(":8443"))
    | select(.value.Handlers["/api/agents"].Proxy == $target)
    | .key
  ')
  if [[ -n $hosts ]]; then
    # The off command changes the handler for Self.DNSName, not any matching host.
    dns_name=$(tailscale status --json | jq -er '.Self.DNSName | strings | rtrimstr(".") | select(length > 0)')
    if grep -Fxq -- "$dns_name:8443" <<< "$hosts"; then
      tailscale serve --https=8443 --set-path /api/agents off
    fi
  fi
}

if [[ ${1:-} == --remove ]]; then
  if [[ -e $unit_path || -L $unit_path ]]; then
    systemctl --user disable --now "$unit"
  fi
  remove_serve_mount
  if [[ -e $extension_target || -L $extension_target ]]; then
    if managed_extension; then
      rm -f -- "$extension_target"
    else
      printf 'Leaving %s: Pocket did not install it.\n' "$extension_target" >&2
    fi
  fi
  exit 0
fi

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
mkdir -p -- "$config_dir"
if [[ -L $config_dir || ! -d $config_dir || ! -O $config_dir || $(stat -c %a -- "$config_dir") != 700 ]]; then
  printf 'Pocket Agents requires an owner-only directory (mode 0700): %s\n' "$config_dir" >&2
  exit 1
fi

if [[ -e $extension_target || -L $extension_target ]] && ! managed_extension; then
  printf 'Refusing to overwrite %s: Pocket did not install it. Move it aside and rerun.\n' "$extension_target" >&2
  exit 1
fi

staged=()
trap 'rm -f -- "${staged[@]}"' EXIT
if [[ ! -e $env_file && ! -L $env_file ]]; then
  if ! owner_login=$(tailscale status --json | jq -er '.Self.UserID as $id | .User[($id | tostring)].LoginName | strings | select(length > 0)'); then
    printf 'Could not derive POCKET_OWNER_LOGIN from Tailscale status.\n' >&2
    exit 1
  fi
  env_tmp=$(mktemp -- "$config_dir/.env.XXXXXXXX")
  staged+=("$env_tmp")
  owner_login=${owner_login//\\/\\\\}
  owner_login=${owner_login//\"/\\\"}
  printf 'POCKET_OWNER_LOGIN="%s"\n' "$owner_login" > "$env_tmp"
  ln -T -- "$env_tmp" "$env_file"
fi
if [[ -L $env_file || ! -f $env_file || ! -O $env_file || $(stat -c %a -- "$env_file") != 600 ]]; then
  printf 'Pocket Agents requires an owner-only environment file (mode 0600): %s\n' "$env_file" >&2
  exit 1
fi

valid_key_hash() {
  local mode size digest='' newline=0
  [[ -f $key_hash && ! -L $key_hash && -O $key_hash ]] || return 1
  read -r mode size < <(stat -c '%a %s' -- "$key_hash") || return 1
  (( (8#$mode & 077) == 0 && (size == 64 || size == 65) )) || return 1
  if IFS= read -r digest < "$key_hash"; then
    newline=1
  fi
  [[ $digest =~ ^[0-9a-fA-F]{64}$ ]] && (( size == 64 + newline ))
}

key_ready=false
if [[ -e $key_hash || -L $key_hash ]]; then
  if ! valid_key_hash; then
    printf 'Expected an owner-only key hash containing one SHA-256 hex digest: %s\n' "$key_hash" >&2
    exit 1
  fi
  key_ready=true
fi

# Stage both files beside their destinations before replacing either one.
mkdir -p -- "${binary%/*}" "${unit_path%/*}"
unit_tmp=$(mktemp -- "$unit_path.XXXXXXXX")
staged+=("$unit_tmp")
install -m 0644 -T -- "$script_dir/$unit" "$unit_tmp"
binary_tmp=$(mktemp -- "$binary.XXXXXXXX")
staged+=("$binary_tmp")
(cd -- "$script_dir/../../agents" && CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags='-s -w' -o "$binary_tmp" .)
chmod 0755 -- "$binary_tmp"

updated=false
publish_if_changed() {
  local source=$1 target=$2 mode=$3
  if [[ -L $target || ! -f $target ]] || ! cmp -s -- "$source" "$target"; then
    updated=true
  elif [[ $(stat -c %a -- "$target") == "$mode" ]]; then
    return
  fi
  mv -fT -- "$source" "$target"
}
publish_if_changed "$binary_tmp" "$binary" 755
publish_if_changed "$unit_tmp" "$unit_path" 644
# The draft extension does not change the service, so it must not trigger a restart.
service_updated=$updated
mkdir -p -- "$extension_dir"
extension_tmp=$(mktemp -- "$extension_target.XXXXXXXX")
staged+=("$extension_tmp")
install -m 0644 -T -- "$script_dir/../../agents/omp-extension/pocket-agents-draft.ts" "$extension_tmp"
publish_if_changed "$extension_tmp" "$extension_target" 644
updated=$service_updated
systemctl --user daemon-reload
printf 'Draft check installed. Running omp sessions need a restart to load it.\n'

if ! "$key_ready"; then
  printf 'Staged Pocket Agents. In your own pane, run and save the key it prints:\n  %q new-key\nThen rerun:\n  %q\n' \
    "$binary" "$script_dir/install-agents.sh"
  exit 0
fi

if "$updated"; then
  systemctl --user try-restart "$unit"
fi
systemctl --user enable --now "$unit"
printf 'Verify the service:\n  systemctl --user status %s\n' "$unit"
printf 'To add the Agents route, run:\n  tailscale serve --bg --https=8443 --set-path /api/agents %q\n' "$serve_target"
printf 'Verify the route:\n  tailscale serve status\n'
