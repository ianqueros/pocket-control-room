#!/usr/bin/env bash
# Scans what would be published: every tracked file plus new files Git does not ignore,
# and the full commit history. Gitleaks runs in Docker, so it needs no local install.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."

image=ghcr.io/gitleaks/gitleaks:v8.30.0
tree="$(mktemp -d)"
trap 'rm -rf -- "$tree"' EXIT

git ls-files -z --cached --others --exclude-standard |
  while IFS= read -r -d '' file; do [[ -e "$file" ]] && printf '%s\0' "$file"; done |
  tar --null -T - -cf - | tar -xf - -C "$tree"
chmod -R a+rX "$tree"

docker run --rm -v "$tree:/scan:ro" "$image" dir /scan --no-banner --redact
docker run --rm -v "$PWD:/repo:ro" -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory \
  -e GIT_CONFIG_VALUE_0='*' "$image" git /repo --no-banner --redact
