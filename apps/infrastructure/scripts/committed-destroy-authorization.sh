#!/usr/bin/env bash
#
# committed-destroy-authorization.sh: decides whether the committed destroy
# authorization applies to the commit being applied.
#
# apps/infrastructure/destroy-authorization.txt holds the change tokens a pull
# request reviewed (see the file and docs/adr/0018). It authorizes only the
# commit that changed it: this script prints the file's absolute path when HEAD
# changed the file relative to its first parent AND the file still names at
# least one token, and prints nothing otherwise. Every later commit leaves the
# file alone, so it gets nothing from it and its plan must destroy nothing. The
# guard (tf-plan-destroy-guard.sh) reads the printed path as
# TF_DESTROY_GUARD_AUTHORIZED_CHANGES_FILE and still demands the exact set.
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

# --name-only against the first parent: a squash merge's whole change.
changed="$(git -C "${ROOT}" diff --name-only 'HEAD^1' HEAD -- "${REL}")" || \
  die "git diff against HEAD's first parent failed"

if [ -z "${changed}" ]; then
  echo "committed-destroy-authorization: HEAD did not change ${REL}; it authorizes nothing on this commit." >&2
  exit 0
fi

FILE="${ROOT}/${REL}"
if [ ! -f "${FILE}" ]; then
  echo "committed-destroy-authorization: HEAD deleted ${REL}; nothing is authorized." >&2
  exit 0
fi

# Comment lines start with '#'; a token never does (it starts with its verb).
if ! grep -v '^[[:space:]]*#' "${FILE}" | grep -q '[^[:space:],]'; then
  echo "committed-destroy-authorization: HEAD changed ${REL} but it names no tokens; nothing is authorized." >&2
  exit 0
fi

echo "committed-destroy-authorization: HEAD changed ${REL}; the guard reads its tokens for this commit only." >&2
printf '%s\n' "${FILE}"
exit 0
