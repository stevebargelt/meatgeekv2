#!/usr/bin/env bash
# Completion guard for the bootstrap shell suites.
# ===========================================================================
# Run: bash assert-suite-completion.sh [suite.sh ...]     (no args = both)
#
# A shell suite that dies partway (a set -e trip, an unbound variable, a parse
# error inside `$( )`) looks like a pass: fewer assertions ran, and the exit
# status may be 0. It happened under macOS bash 3.2 while CI's bash 5 passed.
# Per suite this asserts:
#   1. Completion: the `passed=N failed=M` line was printed, whatever the exit
#      status.
#   2. No failures: failed=0 and exit 0.
#   3. No silent shrink: passed is at or above the pinned floor below.
# It reimplements no assertion; it only proves the suites ran
# (CODING_STANDARDS.md "Every check can fail").
#
# Reproduce a bash 3.2 truncation on macOS:
#     BOOTSTRAP_SUITE_SHELL=/bin/bash bash assert-suite-completion.sh
# This script is written to bash 3.2 syntax.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# The interpreter the suites run under. Defaults to whatever `bash` resolves to
# (Bash 5.x in CI). Override to point at an older bash to reproduce a
# version-specific truncation locally.
BOOTSTRAP_SUITE_SHELL="${BOOTSTRAP_SUITE_SHELL:-bash}"

# --- Pinned minimum assertion counts ---------------------------------------
# Floors, not equalities. Raise one in the same commit that adds assertions.
# Never lower one to make a build pass: a drop means assertions stopped running.
# If assertions were removed on purpose, say so in the commit and lower it there.
EXPECTED_MIN_BOOTSTRAP_TEST=415                  # bootstrap.test.sh
EXPECTED_MIN_OIDC_SUBJECT_INTEGRATION=78         # bootstrap.oidc-subject.integration.test.sh

# Bash 3.2 has no associative arrays — a case lookup is the portable form.
expected_min_for() {
  case "$1" in
    bootstrap.test.sh)
      printf '%s\n' "$EXPECTED_MIN_BOOTSTRAP_TEST" ;;
    bootstrap.oidc-subject.integration.test.sh)
      printf '%s\n' "$EXPECTED_MIN_OIDC_SUBJECT_INTEGRATION" ;;
    *)
      return 1 ;;
  esac
}

DEFAULT_SUITES="bootstrap.test.sh bootstrap.oidc-subject.integration.test.sh"

guard_fail=0
out=""
# So a `timeout`-killed run (CI bounds this script) does not leave the capture
# file behind. Each check_suite call removes its own on the normal paths.
trap 'rm -f "${out:-}"' EXIT

# check_suite <suite-basename>
check_suite() {
  suite_name="$1"
  suite_path="$DIR/$suite_name"

  min="$(expected_min_for "$suite_name")" || {
    printf 'GUARD FAIL - %s: no pinned minimum assertion count is declared for this suite.\n' "$suite_name"
    printf '             Add one to assert-suite-completion.sh (EXPECTED_MIN_*) — an unpinned\n'
    printf '             suite can shrink to zero without anyone noticing.\n'
    guard_fail=$((guard_fail+1))
    return 1
  }

  if [ ! -f "$suite_path" ]; then
    printf 'GUARD FAIL - %s: suite not found at %s\n' "$suite_name" "$suite_path"
    guard_fail=$((guard_fail+1))
    return 1
  fi

  out="$(mktemp)"
  status=0
  # `< /dev/null` so nothing in the suite can block on stdin. Output is captured
  # rather than streamed so the guard can inspect the tail; it is echoed below
  # on failure so a red build still shows the run.
  "$BOOTSTRAP_SUITE_SHELL" "$suite_path" < /dev/null > "$out" 2>&1 || status=$?

  # The LAST summary line wins — a suite is free to print other things after it,
  # but the tally it ends on is the one that counts.
  summary="$(grep -E '^passed=[0-9]+ failed=[0-9]+$' "$out" | tail -1)"

  if [ -z "$summary" ]; then
    # No summary: the suite never reached its last line. Its exit status is reported
    # but not trusted.
    printf 'GUARD FAIL - %s: suite exited WITHOUT printing its "passed=N failed=M" summary.\n' "$suite_name"
    printf '             It did not run to completion — it was TRUNCATED. Assertions after the\n'
    printf '             abort point never executed. Exit status was %d (0 here would mean the\n' "$status"
    printf '             truncation is silent, which is exactly what this guard is for).\n'
    printf '             Interpreter: %s (%s)\n' "$BOOTSTRAP_SUITE_SHELL" "$("$BOOTSTRAP_SUITE_SHELL" -c 'echo "$BASH_VERSION"' 2>/dev/null)"
    printf '             ok lines emitted before the abort: %s\n' "$(grep -c '^ok   - ' "$out")"
    printf '             --- last 10 lines of suite output ---\n'
    tail -10 "$out" | sed 's/^/             /'
    printf '             -------------------------------------\n'
    guard_fail=$((guard_fail+1))
    rm -f "$out"
    return 1
  fi

  # summary is "passed=N failed=M" — split without calling out to sed/awk.
  rest="${summary#passed=}"
  actual_pass="${rest%% *}"
  actual_fail="${summary##*failed=}"

  suite_bad=0

  if [ "$actual_fail" -ne 0 ]; then
    printf 'GUARD FAIL - %s: %s assertion(s) FAILED.\n' "$suite_name" "$actual_fail"
    suite_bad=1
  fi

  if [ "$status" -ne 0 ] && [ "$actual_fail" -eq 0 ]; then
    # Ran to completion, reported no failures, still exited non-zero — something
    # outside the assertions went wrong and must not be swallowed.
    printf 'GUARD FAIL - %s: suite reported failed=0 but exited non-zero (status %d).\n' "$suite_name" "$status"
    suite_bad=1
  fi

  if [ "$actual_pass" -lt "$min" ]; then
    printf 'GUARD FAIL - %s: assertion count SHRANK — ran %s, expected at least %s.\n' "$suite_name" "$actual_pass" "$min"
    printf '             %s assertion(s) that used to run no longer do. If they were removed on\n' "$((min - actual_pass))"
    printf '             purpose, lower EXPECTED_MIN_* in assert-suite-completion.sh in the SAME\n'
    printf '             commit and say why. Do not lower it to make a build green.\n'
    suite_bad=1
  fi

  if [ "$suite_bad" -ne 0 ]; then
    printf '             --- suite output ---\n'
    sed 's/^/             /' "$out"
    printf '             --------------------\n'
    guard_fail=$((guard_fail+1))
    rm -f "$out"
    return 1
  fi

  printf 'GUARD ok   - %s: completed, passed=%s failed=%s (floor %s)\n' \
    "$suite_name" "$actual_pass" "$actual_fail" "$min"
  rm -f "$out"
  return 0
}

if [ "$#" -gt 0 ]; then
  suites="$*"
else
  suites="$DEFAULT_SUITES"
fi

for s in $suites; do
  check_suite "$(basename "$s")" || true
done

printf -- '-----------------------------------------\n'
if [ "$guard_fail" -ne 0 ]; then
  printf 'bootstrap suite completion guard: FAILED (%d suite(s))\n' "$guard_fail"
  exit 1
fi
printf 'bootstrap suite completion guard: OK\n'
exit 0
