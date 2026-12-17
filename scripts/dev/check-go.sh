#!/usr/bin/env bash
set -euo pipefail

if (( $# != 1 )); then
  printf 'Usage: %s MODULE\n' "$0" >&2
  exit 2
fi
module=$1
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd -- "$script_dir/../../$module"

go vet ./...
go run honnef.co/go/tools/cmd/staticcheck@v0.8.2 ./...

# Existing non-test functions over 15 (complexity:name). Lower or remove entries
# as the functions are simplified; do not add new exceptions.
baseline="$module-complexity-baseline.txt"
go run github.com/fzipp/gocyclo/cmd/gocyclo@v0.6.0 -ignore '_test\.go$' . |
  awk '$1 > 15 {print $1 ":" $3}' | LC_ALL=C sort |
  diff -u --label "$baseline" --label 'functions above 15' "$script_dir/$baseline" -

go test -race -count=1 ./...
