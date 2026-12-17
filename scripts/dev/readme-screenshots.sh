#!/usr/bin/env bash
# Regenerates docs/screenshots/*.png from a fresh demo, so they always match the current UI.
# Needs the Playwright browsers: make e2e-browsers.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."

export POCKET_DEMO_PORT="${POCKET_DEMO_PORT:-18081}"
demo=(docker compose --env-file demo/demo.env -p "pocket-demo-shots-$$")
url="http://127.0.0.1:$POCKET_DEMO_PORT"
trap '"${demo[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true' EXIT

"${demo[@]}" up -d --build --quiet-pull
(cd app && pnpm install --frozen-lockfile >/dev/null)

# The demo opens its incident on purpose after about a minute.
for (( attempt = 1; ; attempt++ )); do
  status="$(curl -fsS --max-time 3 "$url/api/checks" 2>/dev/null |
    jq -r '.groups[].checks[] | select(.id == "initech-checkout") | .status' 2>/dev/null || true)"
  [[ "$status" == fail ]] && break
  if (( attempt > 90 )); then
    printf 'The demo incident did not open in time (status: %s)\n' "${status:-none}" >&2
    exit 1
  fi
  sleep 2
done
sleep 5  # let the incident reach the board's next poll

node app/scripts/readme-screenshots.mjs "$url"
printf 'Wrote docs/screenshots/{board,agents,task}.png\n'
