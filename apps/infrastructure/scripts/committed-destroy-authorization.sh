#!/usr/bin/env bash
#
# committed-destroy-authorization.sh: decides whether the committed destroy
# authorization applies to the commit being applied.
#
# apps/infrastructure/destroy-authorization.txt holds the change tokens a pull
# request reviewed (see the file and docs/adr/0018). It authorizes only the
# commit that changed its tokens: this script prints the file's absolute path
# when HEAD's token set differs from its first parent's AND HEAD's names at least
# one token, and prints nothing otherwise. Every later commit leaves the tokens
# alone, so it gets nothing from them and its plan must destroy nothing. An edit
# of the comments, the order, the separators or the line endings leaves the set
# as it was, so it re-arms nothing either. The guard (tf-plan-destroy-guard.sh)
# reads the printed path as TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE and still
# demands the exact set.
#
# Exit codes:
#   0  decided: a path, or nothing.
#   2  could not decide (not a git work tree, HEAD has no parent in this clone:
#      check out with fetch-depth 2). The apply stops; nothing is authorized.
#
# Portability: plain POSIX sh, like the guard; the fixtures run it under bash
# and dash.
#
# Usage:
#   committed-destroy-authorization.sh [<repo-root>]     # default: this repo
set -u

die() { echo "committed-destroy-authorization: FATAL: $*" >&2; exit 2; }

REL="apps/infrastructure/destroy-authorization.txt"

if [ -n "${1:-}" ]; then
  ROOT="$1"
else
  ROOT="$(cd "$(dirname "$0")/../../.." && pwd)" || die "cannot resolve the repository root"
fi

command -v git >/dev/null 2>&1 || die "git is required but not on PATH"
git -C "${ROOT}" rev-parse --verify --quiet HEAD >/dev/null 2>&1 || \
  die "${ROOT} is not a git work tree with a HEAD commit"
git -C "${ROOT}" rev-parse --verify --quiet 'HEAD^1' >/dev/null 2>&1 || \
  die "HEAD has no parent in this clone (shallow? check out with fetch-depth: 2), so whether it changed ${REL} cannot be told"

# The token set the guard would read: comments dropped, split on commas and
# whitespace (CR included), sorted and de-duplicated, as the guard normalizes it.
tokens() {
  grep -v '^[[:space:]]*#' \
    | tr ',' '\n' \
    | tr -s '[:space:]' '\n' \
    | sed '/^$/d' \
    | LC_ALL=C sort -u
}

FILE="${ROOT}/${REL}"
if [ -f "${FILE}" ]; then
  now="$(tokens < "${FILE}")"
else
  now=""
fi

# Against the first parent: a squash merge's whole change. A file the parent
# lacks has no tokens there.
if git -C "${ROOT}" cat-file -e "HEAD^1:${REL}" 2>/dev/null; then
  before="$(git -C "${ROOT}" show "HEAD^1:${REL}" | tokens)" || \
    die "cannot read ${REL} at HEAD's first parent"
else
  before=""
fi

if [ -z "${now}" ]; then
  echo "committed-destroy-authorization: ${REL} names no tokens at HEAD; nothing is authorized." >&2
  exit 0
fi

if [ "${now}" = "${before}" ]; then
  echo "committed-destroy-authorization: HEAD did not change the tokens in ${REL}; they authorize nothing on this commit." >&2
  exit 0
fi

echo "committed-destroy-authorization: HEAD changed the tokens in ${REL}; the guard reads them for this commit only." >&2
printf '%s\n' "${FILE}"
exit 0
