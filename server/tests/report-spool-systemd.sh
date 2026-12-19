#!/bin/bash
# Run as root on a systemd host after installing the Pocket reporter; pass the backup user.
set -euo pipefail
umask 077
[[ $EUID == 0 && $# == 1 && $1 != root ]]
job=/usr/local/libexec/pocket/report-job
state=$(mktemp -d /var/lib/pocket-report/test.XXXXXXXX)
listener=
trap 'if [[ -n $listener ]]; then kill "$listener" 2>/dev/null || :; wait "$listener" 2>/dev/null || :; fi; rm -rf -- "$state"' EXIT
printf '%064d\n' 0 > "$state/token"

# Listen but never answer, so each attempt must hit the curl time limit.
python3 - "$state/port" <<'PY' &
import signal
import socket
import sys
from pathlib import Path

with socket.create_server(('127.0.0.1', 0)) as server:
    port = Path(sys.argv[1])
    staged = port.with_suffix('.tmp')
    staged.write_text(str(server.getsockname()[1]))
    staged.rename(port)
    signal.pause()
PY
listener=$!
for ((i=0; i<100; i++)); do
  [[ -s $state/port ]] && break
  sleep .02
done
printf 'https://127.0.0.1:%s\n' "$(<"$state/port")" > "$state/report-url"

run_case() {
  local mode=$1 hook spool unit start output file check rc=0
  local -a properties=() checks=()
  unit=pocket-report-${state##*/}-$mode
  spool=$state/spool-$mode
  install -d -m 0700 -- "$spool"
  case $mode in
    stages)
      checks=(spool-main spool-apps spool-archive)
      hook="-$job finish stages ${checks[*]}"
      ;;
    unit)
      checks=(spool-unit)
      hook="-+$job finish unit $2 ${checks[*]}"
      properties=(-p "User=$2" -p NoNewPrivileges=yes -p CapabilityBoundingSet=)
      ;;
  esac
  start=$SECONDS
  # Keep only test data in the root-only directory. The backup user runs the installed script.
  # shellcheck disable=SC2016
  output=$(systemd-run --wait --pipe --collect --unit="$unit" --service-type=oneshot \
    --expand-environment=no -p TimeoutStopSec=10s \
    -p "RuntimeDirectory=$unit" -p RuntimeDirectoryMode=0700 \
    -p ProtectSystem=strict -p "ReadWritePaths=$spool" \
    -p "ExecStartPre=-$job start" -p "ExecStopPost=$hook" "${properties[@]}" \
    -p "BindReadOnlyPaths=$state/report-url:/etc/pocket/report-url" \
    --setenv="POCKET_REPORT_TOKEN_FILE=$state/token" --setenv="POCKET_REPORT_SPOOL_DIR=$spool" \
    /bin/bash -ec '
      job=$1
      shift
      for check; do
        "$job" record "$check" ok "Report test completed" "{\"items\":{\"db\":true}}"
      done
    ' _ "$job" "${checks[@]}" 2>&1) || rc=$?
  printf '%s\n' "$output"
  [[ $rc == 0 && $output == *'Finished with result: success'* && $((SECONDS - start)) -lt 8 ]]
  for check in "${checks[@]}"; do
    for file in "$spool"/*."$check".*.json; do
      [[ $(stat -c '%a:%u' -- "$file") == 600:0 ]]
      jq -e '.status == "ok" and .evidence.items.db == true and .started_at <= .ended_at' \
        "$file" >/dev/null
    done
  done
}

run_case stages
run_case unit "$1"
echo 'Pocket report spool systemd tests passed'
