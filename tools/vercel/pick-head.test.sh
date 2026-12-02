#!/usr/bin/env bash
#
# Tests tools/vercel/pick-head.sh against a throwaway git repository whose
# linear history stands for main. No network.
#
#   bash tools/vercel/pick-head.test.sh
set -u

SCRIPT="$(cd "$(dirname "$0")" && pwd)/pick-head.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0

cd "$WORK" || exit 1
git init -q -b main
git config user.email t@example.invalid
git config user.name test
commit() { echo "$1" > f; git add f; git commit -qm "$1"; git rev-parse HEAD; }
c1="$(commit one)"
c2="$(commit two)"
c3="$(commit three)"
c4="$(commit four)"
git checkout -qb side "$c2"
side="$(commit side)"
git checkout -q main

# expect WANT NAME CI_SHA [LISTED...]: runs the script with main as MAIN_REF and
# checks the sha= line it writes to GITHUB_OUTPUT.
expect() {
  local want="$1" name="$2" out got status
  shift 2
  : > "$WORK/github_output"
  out="$(GITHUB_OUTPUT="$WORK/github_output" bash "$SCRIPT" main "$@" 2>&1)"
  status=$?
  got="$(sed -n 's/^sha=//p' "$WORK/github_output")"
  if [ "$status" != 0 ]; then
    echo "FAIL $name: exit $status: $out"; failures=$((failures + 1))
  elif [ "$got" != "$want" ]; then
    echo "FAIL $name: sha=$got, want $want: $out"; failures=$((failures + 1))
  elif ! printf '%s' "$out" | grep -qF -- "newest main commit with a green CI/CD Pipeline: $want" \
    && ! printf '%s' "$out" | grep -qF -- "picking $want"; then
    echo "FAIL $name: output does not name $want: $out"; failures=$((failures + 1))
  else
    echo "ok   $name"
  fi
}

expect "$c4" "the listing lags and returns an older green commit than CI_SHA: CI_SHA" "$c4" "$c3"
expect "$c4" "the listing leaves CI_SHA out and sorts by creation, not commit order: CI_SHA" \
  "$c4" "$c2" "$c3" "$c1"
expect "$c4" "the listing has a newer green commit than CI_SHA (a later merge's CI passed first): it" \
  "$c2" "$c3" "$c4" "$c1"
expect "$c3" "the listing is empty: CI_SHA" "$c3"
expect "$c3" "an empty listed entry is ignored" "$c3" ""
expect "$c2" "a listed commit that is not on main is ignored" "$c2" "$side"
expect "$c3" "a listed sha unknown to git is ignored" "$c3" 0123456789abcdef0123456789abcdef01234567
expect "$side" "no candidate on main: CI_SHA" "$side"

if bash "$SCRIPT" main >/dev/null 2>&1; then
  echo "FAIL one argument: exit 0, want non-zero"; failures=$((failures + 1))
else
  echo "ok   one argument: usage error"
fi

[ "$failures" -eq 0 ] || { echo "$failures failing case(s)"; exit 1; }
echo "all cases pass"
