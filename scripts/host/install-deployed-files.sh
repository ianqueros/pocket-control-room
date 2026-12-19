#!/bin/bash
# Install the drift job on a host that already has Pocket reporting configured.
set -euo pipefail
umask 077

if (( EUID != 0 || $# != 3 )); then
  printf 'Run as root: %s HOST USER PATH_LIST (use - for no home paths)\n' "$0" >&2
  exit 2
fi
src=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
config=/etc/pocket
[[ -x /usr/local/bin/pocket-report && -s $config/report-url && -s $config/report-token ]] || {
  printf 'Install the Pocket reporter, report URL and host token first.\n' >&2
  exit 1
}
if [[ -L $config || ! -d $config || ! -O $config ||
  ! $(stat -c %a -- "$config") =~ ^[0-7][0145][0145]$ ]]; then
  printf 'Expected a root-owned Pocket config directory without group or public write access.\n' >&2
  exit 1
fi

staged=()
trap 'if (( ${#staged[@]} )); then rm -f -- "${staged[@]}"; fi' EXIT
paths=$(mktemp -- "$config/.deployed-files.paths.XXXXXXXX")
staged+=("$paths")
"$src/pocket-deployed-files" --prepare "$@" > "$paths"

destinations=(/usr/local/bin/pocket-deployed-files
  /etc/systemd/system/pocket-deployed-files.service
  /etc/systemd/system/pocket-deployed-files.timer)
for dest in "${destinations[@]}"; do
  pending=$(mktemp -- "${dest%/*}/.${dest##*/}.XXXXXXXX")
  staged+=("$pending")
  mode=0644
  if [[ $dest == /usr/local/bin/* ]]; then mode=0755; fi
  install -o root -g root -m "$mode" -- "$src/${dest##*/}" "$pending"
done
mv -fT -- "$paths" "$config/deployed-files.paths"
for i in "${!destinations[@]}"; do
  mv -fT -- "${staged[i+1]}" "${destinations[i]}"
done
systemctl daemon-reload
systemctl enable --now pocket-deployed-files.timer
