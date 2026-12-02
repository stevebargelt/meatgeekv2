#!/usr/bin/env bash
#
# Tests tools/shell-checks/needs-portability.sh: which pull request file lists
# run the macOS shell-portability job.
#
#   bash tools/shell-checks/needs-portability.test.sh
set -u

SCRIPT="$(cd "$(dirname "$0")" && pwd)/needs-portability.sh"
failures=0

expect() {
  local want="$1" name="$2" files="$3" got
  got="$(printf '%s' "$files" | bash "$SCRIPT")"
  if [ "$got" = "$want" ]; then echo "ok   $name"; else echo "FAIL $name: got '$got', want '$want'"; failures=$((failures + 1)); fi
}

nl='
'
expect false "web and docs only: skip" "apps/web/src/a.tsx${nl}docs/x.md${nl}"
expect false "iOS and its workflow only: skip" "apps/ios/MeatGeek/A.swift${nl}.github/staged-workflows/ios.yml${nl}"
expect false "a .sh in the middle of a name: skip" "docs/a.sh.md${nl}"
expect true  "a .sh anywhere: run" "docs/x.md${nl}tools/agent-precheck.sh${nl}"
expect true  "the last path without a newline: run" "docs/x.md${nl}tools/agent-precheck.sh"
expect true  "tools/shell-checks fixture: run" "tools/shell-checks/fixtures/a.txt${nl}"
expect true  "the suite list: run" "tools/test-repeat/suites.mjs${nl}"
expect true  "a gate fixture: run" "apps/infrastructure/scripts/fixtures/x.json${nl}"
expect true  "root main.tf, which fixture runners read: run" "apps/infrastructure/main.tf${nl}"
expect true  "a module, which fixture runners copy: run" "apps/infrastructure/modules/cosmos-db/main.tf${nl}"
expect true  "any workflow, which bootstrap.test.sh reads: run" ".github/workflows/ios.yml${nl}"
expect true  "no paths at all: run" ""

many="$(for i in $(seq 1 3000); do printf 'docs/f%s.md\n' "$i"; done)"
expect true  "3000 paths, the API's cap: run" "$many${nl}"
expect false "2999 paths, none a shell input: skip" "$(printf '%s\n' "$many" | sed 1d)${nl}"

[ "$failures" -eq 0 ] || { echo "$failures failing case(s)"; exit 1; }
echo "all cases pass"
