#!/usr/bin/env bash
#
# needs-portability.sh: whether a pull request's or a push's changed files
# give portability.sh anything to find (#643, #812). Reads one repository path
# per line on stdin, prints `true` or `false`, exits 0. CI's shell-changes job
# feeds it the pull request's files, or a push to main's
# (push-changed-files.sh), and runs the macOS shell-portability job only on
# `true`. The one rule for both events.
#
#   gh api repos/OWNER/REPO/pulls/N/files --paginate --jq '.[].filename' \
#     | bash tools/shell-checks/needs-portability.sh
#
# `true` when any path is something portability.sh parses or runs, or a file
# its suites read:
#   - a *.sh anywhere (every tracked one is parsed);
#   - tools/shell-checks/ (the check itself) and tools/test-repeat/ (the list
#     of suites it runs);
#   - apps/infrastructure/ (the bootstrap and fixture suites, and the root
#     *.tf, modules/, README.md and lock file the fixture runners copy);
#   - .github/workflows/ (bootstrap.test.sh reads every workflow).
# Also `true` when it cannot be sure: no paths at all, or 3000 or more (the
# pull request files API lists at most 3000, so the rest are unseen).
set -euo pipefail

PATTERN='\.sh$|^tools/shell-checks/|^tools/test-repeat/|^apps/infrastructure/|^\.github/workflows/'
MAX_LISTED=3000

paths="$(grep -v '^$' || true)"
n=0
[ -z "$paths" ] || n="$(printf '%s\n' "$paths" | wc -l | tr -d ' ')"
hit=false
if printf '%s\n' "$paths" | grep -qE "$PATTERN"; then
  hit=true
fi
if [ "$n" -eq 0 ] || [ "$n" -ge "$MAX_LISTED" ]; then
  hit=true
fi
echo "$hit"
