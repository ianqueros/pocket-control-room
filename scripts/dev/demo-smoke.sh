#!/usr/bin/env bash
# Runs the README quick start from scratch in its own Compose project and checks what a
# visitor would see: probes running, seeded reports accepted, tasks and agents readable.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."

export POCKET_DEMO_PORT="${POCKET_DEMO_PORT:-18080}"
demo=(docker compose --env-file demo/demo.env -p "pocket-demo-smoke-$$")
url="http://127.0.0.1:$POCKET_DEMO_PORT"
trap '"${demo[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true' EXIT

"${demo[@]}" up -d --build --quiet-pull

status() { # status <check-id>: the check's board status, or empty
  curl -fsS --max-time 3 "$url/api/checks" 2>/dev/null |
    jq -r --arg id "$1" '.groups[].checks[] | select(.id == $id) | .status' 2>/dev/null || true
}

for (( attempt = 1; ; attempt++ )); do
  if [[ "$(status globex-api-ready)" == ok && "$(status homelab-backup)" == ok &&
        "$(status vps-collector)" == ok ]]; then
    break
  fi
  if (( attempt > 90 )); then
    "${demo[@]}" ps -a >&2
    "${demo[@]}" logs --tail 40 >&2
    printf 'Demo did not reach a working board in time\n' >&2
    exit 1
  fi
  sleep 2
done

tasks="$(curl -fsS "$url/api/tasks" | jq '[.. | objects | select(has("slug"))] | length')"
agents="$(curl -fsS -H 'Authorization: Bearer demo' "$url/api/agents" | jq '.agents | length')"
curl -fsS "$url/" | grep -q '<div id="root">'
if (( tasks == 0 || agents == 0 )); then
  printf 'Demo started but tasks (%s) or agents (%s) are empty\n' "$tasks" "$agents" >&2
  exit 1
fi
printf 'Demo OK: board, %s task entries, %s agents\n' "$tasks" "$agents"
