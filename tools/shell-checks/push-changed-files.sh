#!/usr/bin/env bash
#
# push-changed-files.sh: the files a push changed, one per line, for
# needs-portability.sh (#812). CI's shell-changes job runs it on a push to main
# with the push's before and after commits (a clone with full history):
#
#   bash tools/shell-checks/push-changed-files.sh "$BEFORE" "$AFTER" \
#     | bash tools/shell-checks/needs-portability.sh
#
# Prints nothing when it cannot tell what changed: no before commit, an
# all-zeros one (a new branch) or one the clone does not have (a force push).
# needs-portability.sh reads an empty list as "run", so an unknown push still
# runs shell-portability. Always exits 0.
set -uo pipefail

before="${1:-}"
after="${2:-HEAD}"

case "$before" in
'' | *[!0]*) ;;
*) exit 0 ;;
esac
[ -n "$before" ] || exit 0
git cat-file -e "${before}^{commit}" 2>/dev/null || exit 0
git diff --name-only "$before" "$after" 2>/dev/null || true
