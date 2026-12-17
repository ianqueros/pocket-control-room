#!/usr/bin/env bash
# Checks the tools `make ci` needs. Versions come from the project's own
# manifests, so this file never pins a second copy of them.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."

failed=0
ok() { printf '  ok    %-15s %s\n' "$1" "$2"; }
bad() { printf '  FAIL  %-15s %s\n' "$1" "$2"; failed=1; }
# at_least <have> <want>: dotted version compare.
at_least() { [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" == "$2" ]]; }

check() { # check <name> <wanted> <version command...>
  local name="$1" want="$2" have
  shift 2
  if ! command -v "$1" >/dev/null; then bad "$name" "not installed (need $want)"; return; fi
  have="$("$@" 2>/dev/null | grep -oE '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -1)" || true
  if [[ -n "$have" ]] && at_least "$have" "$want"; then ok "$name" "$have"; else bad "$name" "${have:-unknown}, need >= $want"; fi
}

go_want="$(awk '$1 == "go" {print $2}' worker/go.mod)"
node_want="$(jq -r '.engines.node' app/package.json | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)"
pnpm_want="$(jq -r '.packageManager' app/package.json | cut -d @ -f 2)"
python_want="$(grep -oE 'requires-python = "==[0-9.]+' server/pyproject.toml | grep -oE '[0-9]+\.[0-9]+')"

echo "Pocket toolchain:"
# Engine 28 isolates loopback port publishing and exposes gw_priority (API 1.48).
check docker 28.0 docker version --format '{{.Server.Version}}'
check "docker compose" 2.33.1 docker compose version --short
# Go auto-selects the toolchain from the module, not the repository root.
cd worker
check go "$go_want" go env GOVERSION
cd ..
check uv 0.5 uv --version
check python3 "$python_want" python3 --version
check node "$node_want" node --version
check pnpm "$pnpm_want" pnpm --version
check bun 1.1 bun --version
for tool in jq openssl curl uvx; do
  if command -v "$tool" >/dev/null; then ok "$tool" "found"; else bad "$tool" "not installed"; fi
done

if (( failed )); then
  echo "Install the missing tools above; versions come from go.mod, pyproject.toml and app/package.json." >&2
  exit 1
fi
