#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."

fixtures="$(mktemp -d)"
export COMPOSE_PROJECT_NAME="pocket-e2e-$$"
export COMPOSE_FILE="$PWD/compose.yaml:$PWD/compose.assets.yaml:$PWD/compose.subscription-usage.yaml:$PWD/app/e2e/compose.yaml"
export POCKET_TASKS_DIR="$fixtures/tasks"
export POCKET_MANIFEST_DIR="$fixtures/manifest"
export POCKET_HTTP_PORT=0
export POCKET_PUBLIC_HTTP_PORT=0
export POCKET_TASKS_BASE_URL=http://tasks:8080
export POCKET_OWNER_LOGIN=pocket-e2e@example.invalid
export POCKET_DB_PASSWORD="$(openssl rand -hex 24)"
export POCKET_WORKER_TOKEN="$(openssl rand -hex 32)"
export POCKET_E2E_HOMELAB_REPORT_TOKEN="$(openssl rand -hex 32)"
export POCKET_E2E_WORKSTATION_REPORT_TOKEN="$(openssl rand -hex 32)"
export POCKET_CHECKS_FILE="$PWD/app/e2e/checks.json"
export POCKET_E2E_PROBE_STATE="$fixtures/probe-state"
export POCKET_ALERTS_SOURCE="$POCKET_E2E_PROBE_STATE/alerts.json"
export POCKET_CONFIG_DIR="$fixtures/credentials" POCKET_CONFIG_UID="$(id -u)" POCKET_CONFIG_GID="$(id -g)"
# Required for base Compose interpolation; the e2e overlay removes this mount.
export POCKET_COLLECTOR_KEY_FILE="$POCKET_CONFIG_DIR/unused-collector-key"
export POCKET_GROUP_ASSETS_DIR="$fixtures/group-assets"
export POCKET_SUBSCRIPTION_USAGE_SOURCE="$fixtures/subscription-usage"
cleanup() {
  if [[ -n "${tls_pid:-}" ]]; then
    kill "$tls_pid" 2>/dev/null || true
    wait "$tls_pid" 2>/dev/null || true
  fi
  docker compose down --volumes --rmi local || true
  rm -rf -- "$fixtures"
}
trap cleanup EXIT
mkdir -p -- "$POCKET_TASKS_DIR"/{doing,completed,backlog} "$POCKET_MANIFEST_DIR" "$POCKET_E2E_PROBE_STATE"
mkdir -m 700 -- "$POCKET_CONFIG_DIR"
mkdir -m 700 -- "$POCKET_GROUP_ASSETS_DIR"
mkdir -m 700 -- "$POCKET_SUBSCRIPTION_USAGE_SOURCE"
cp app/e2e/fixtures/subscription-usage.json "$POCKET_SUBSCRIPTION_USAGE_SOURCE/snapshot.json"
cp demo/group-assets/example.svg "$POCKET_GROUP_ASSETS_DIR/"
cat > "$POCKET_GROUP_ASSETS_DIR/groups.json" <<'EOF'
{
  "Acme": {"file":"example.svg"},
  "Globex": {"url":"https://images.example.invalid/logo.svg"},
  "Initech": {"file":"missing.png"}
}
EOF
# Keep the real server policy, but exercise recovery without waiting five minutes.
jq '.recovery_seconds = 2' alerts.example.json > "$POCKET_E2E_PROBE_STATE/alerts.json"
(
  umask 077
  printf '123:test-telegram-token\n' > "$POCKET_CONFIG_DIR/telegram_bot_token"
  printf '456\n' > "$POCKET_CONFIG_DIR/telegram_chat_id"
  printf 'test-resend-key\n' > "$POCKET_CONFIG_DIR/resend_api_key"
  printf '{"homelab":"%s","workstation":"%s"}\n' \
    "$(printf '%s' "$POCKET_E2E_HOMELAB_REPORT_TOKEN" | sha256sum | cut -d ' ' -f 1)" \
    "$(printf '%s' "$POCKET_E2E_WORKSTATION_REPORT_TOKEN" | sha256sum | cut -d ' ' -f 1)" \
    > "$POCKET_CONFIG_DIR/report-token-hashes.json"
  openssl rand -hex 32 > "$POCKET_CONFIG_DIR/gateway-proof"
)
cat > "$POCKET_TASKS_DIR/doing/alpha.md" <<'EOF'
# Alpha review

The brief for Alpha.
EOF
cat > "$POCKET_TASKS_DIR/doing/alpha-result.md" <<'EOF'
# Alpha result

The first result is ready. See the [completed brief](../completed/closed.md#notes).

<script>document.title = 'Unsafe'</script>
EOF
cat > "$POCKET_TASKS_DIR/completed/closed.md" <<'EOF'
# Closed task

## Notes

These are the archived notes.
EOF
cat > "$POCKET_TASKS_DIR/completed/closed-result.md" <<'EOF'
# Closed result

This result is archived.
EOF
printf '# Waiting task\n\nThis task has no result yet.\n' > "$POCKET_TASKS_DIR/doing/waiting.md"
printf '# Later task\n' > "$POCKET_TASKS_DIR/backlog/later.md"
printf '# Invalid filename\n' > "$POCKET_TASKS_DIR/doing/Bad_Name.md"
mkdir -p -- "$POCKET_TASKS_DIR/completed/images"
cp app/e2e/fixtures/wide.png "$POCKET_TASKS_DIR/completed/images/wide.png"
cat > "$POCKET_TASKS_DIR/doing/diagrams.md" <<'EOF'
# Diagram task

```mermaid
flowchart LR
  Brief["Brief & plan"] --> Build --> Result
```

![Wide chart](../completed/images/wide.png)

![Remote chart](https://images.example.invalid/remote.png)

```mermaid
flowchart LR
  Broken -->
```
EOF
chmod -R a+rX "$POCKET_TASKS_DIR" "$POCKET_MANIFEST_DIR" "$POCKET_E2E_PROBE_STATE"

# Reserve two distinct origins on one RP ID before Compose reads its environment.
# Keep existing browser tests on private HTTP; only WebAuthn tests use this local TLS pair.
mkdir -m 700 "$fixtures/tls"
(umask 077; openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 \
  -subj /CN=localhost -addext subjectAltName=DNS:localhost \
  -keyout "$fixtures/tls/key.pem" -out "$fixtures/tls/cert.pem") 2>/dev/null
coproc POCKET_TLS { exec node app/e2e/tls-proxy.mjs "$fixtures/tls/key.pem" "$fixtures/tls/cert.pem"; }
tls_pid="$POCKET_TLS_PID"
read -r -t 10 POCKET_PRIVATE_ORIGIN POCKET_PUBLIC_ORIGIN <&"${POCKET_TLS[0]}"
export POCKET_PRIVATE_ORIGIN POCKET_PUBLIC_ORIGIN
export POCKET_E2E_PRIVATE_URL="$POCKET_PRIVATE_ORIGIN" POCKET_E2E_PUBLIC_URL="$POCKET_PUBLIC_ORIGIN"

docker compose build
if ! docker compose up -d --no-build server app tasks probe; then
  docker compose logs --tail 40 >&2
  exit 1
fi
export POCKET_E2E_URL="http://$(docker compose port app 8080)"
printf '%s %s\n' "$POCKET_E2E_URL" "http://$(docker compose port app 8081)" >&"${POCKET_TLS[1]}"
for attempt in {1..30}; do
  if curl -fsS --max-time 1 -H "Tailscale-User-Login: $POCKET_OWNER_LOGIN" "$POCKET_E2E_URL/api/health" >/dev/null 2>&1 &&
     curl -fsS --max-time 1 -H "Tailscale-User-Login: $POCKET_OWNER_LOGIN" "$POCKET_E2E_URL/api/tasks" >/dev/null 2>&1; then
    # The backend networks must not be able to reach the gateway's trusted listeners.
    ingress_ip="$(docker compose exec -T app node -e '
      require("node:dns").lookup(process.env.POCKET_INGRESS_HOST, (error, address) => {
        if (error) throw error;
        console.log(address);
      });
    ')"
    docker compose exec -T server python - "$ingress_ip" <<'PY'
import sys
from socket import create_connection, gethostbyname

for address in (gethostbyname("app"), sys.argv[1]):
    for port in (8080, 8081):
        try:
            with create_connection((address, port), timeout=1):
                raise SystemExit(f"Gateway listener {port} is reachable from the backend")
        except (ConnectionRefusedError, TimeoutError):
            pass
PY
    docker compose exec -T server python - < app/e2e/collector-report.py
    docker compose exec -T server python - policy < app/e2e/collector-report.py
    docker compose up -d --no-build --no-deps worker
    export POCKET_E2E_REPORT_SUCCESS_AT="$(date -u -d '2 minutes ago' +%FT%T.000Z)"
    report_start="$(date -u -d '3 minutes ago' +%FT%T.000Z)"
    curl -fsS --max-time 5 \
      -H "Authorization: Bearer $POCKET_E2E_HOMELAB_REPORT_TOKEN" \
      --json @- "$POCKET_E2E_URL/api/reports/local-backup" <<EOF
{
  "status": "ok",
  "started_at": "$report_start",
  "ended_at": "$POCKET_E2E_REPORT_SUCCESS_AT",
  "summary": "Fixture backup completed",
  "evidence": {"snapshot": "initial-snapshot"}
}
EOF
    pnpm --dir app test:e2e "$@"
    if (( $# == 0 )) && ! docker compose exec -T server pocket test-alert; then
      docker compose logs --tail 60 server >&2
      exit 1
    fi
    exit
  fi
  sleep 1
done
docker compose logs --tail 40 >&2
printf 'Pocket did not become ready\n' >&2
exit 1
