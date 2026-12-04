#!/usr/bin/env bash
# Fails when a file the branch changes is not formatted by Prettier. "Changed"
# is every file that differs from the merge base with <base> (committed,
# uncommitted and untracked alike), minus deleted files. Prettier skips what
# .prettierignore and .gitignore list and files it has no parser for.
#
#   bash tools/format-check/check-changed.sh [<base>]   # default origin/main
#
# To fix: npx prettier --write <file>
set -euo pipefail
cd "$(dirname "$0")/../.."
base="${1:-origin/main}"
merge_base="$(git merge-base "$base" HEAD)"

list="$(mktemp)"
trap 'rm -f "$list"' EXIT
{
  git diff -z --name-only --diff-filter=d "$merge_base" --
  git ls-files -z --others --exclude-standard
} >"$list"

if [ ! -s "$list" ]; then
  echo "format-check: no changed files"
  exit 0
fi
xargs -0 npx --no-install prettier --check --ignore-unknown -- <"$list"
