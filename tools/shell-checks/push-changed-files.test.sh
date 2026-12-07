#!/usr/bin/env bash
#
# Tests tools/shell-checks/push-changed-files.sh against throwaway git
# repositories: which files a push to main changed, for needs-portability.sh.
#
#   bash tools/shell-checks/push-changed-files.test.sh
set -u

SCRIPT="$(cd "$(dirname "$0")" && pwd)/push-changed-files.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0

cd "$WORK" || exit 1
git init -q
git config user.email t@example.invalid
git config user.name test
mkdir -p docs tools
echo a > docs/a.md; echo a > tools/x.sh
git add -A && git commit -qm base
base="$(git rev-parse HEAD)"
echo b > docs/a.md; git commit -qam docs
echo b > docs/b.md; git add -A; git commit -qm docs2
head="$(git rev-parse HEAD)"

# expect NAME WANT BEFORE AFTER: the script prints exactly WANT and exits 0.
expect() {
  local name="$1" want="$2" got status
  got="$(bash "$SCRIPT" "$3" "$4" 2>/dev/null)"
  status=$?
  if [ "$status" != 0 ]; then
    echo "FAIL $name: exit $status"; failures=$((failures + 1))
  elif [ "$got" != "$want" ]; then
    echo "FAIL $name: got '$got', want '$want'"; failures=$((failures + 1))
  else
    echo "ok   $name"
  fi
}

nl='
'
expect "every commit of the push, not only the last" "docs/a.md${nl}docs/b.md" "$base" "$head"
expect "a new branch (before is all zeros): nothing, so the check runs" "" \
  0000000000000000000000000000000000000000 "$head"
expect "before not in the clone (a force push): nothing, so the check runs" "" \
  1111111111111111111111111111111111111111 "$head"
expect "no before at all: nothing, so the check runs" "" "" "$head"

# End to end with needs-portability.sh: a docs-only push skips, an unknown before runs.
NEEDS="$(dirname "$SCRIPT")/needs-portability.sh"
got="$(bash "$SCRIPT" "$base" "$head" | bash "$NEEDS")"
if [ "$got" = false ]; then echo "ok   docs-only push: skip"; else echo "FAIL docs-only push: got $got"; failures=$((failures + 1)); fi
echo c > tools/x.sh; git commit -qam sh
got="$(bash "$SCRIPT" "$head" "$(git rev-parse HEAD)" | bash "$NEEDS")"
if [ "$got" = true ]; then echo "ok   push changing a .sh: run"; else echo "FAIL .sh push: got $got"; failures=$((failures + 1)); fi
got="$(bash "$SCRIPT" 1111111111111111111111111111111111111111 "$head" | bash "$NEEDS")"
if [ "$got" = true ]; then echo "ok   unknown before: run"; else echo "FAIL unknown before: got $got"; failures=$((failures + 1)); fi

[ "$failures" -eq 0 ] || { echo "$failures failing case(s)"; exit 1; }
echo "all cases pass"
