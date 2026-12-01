#!/usr/bin/env bash
#
# Tests tools/vercel/ignore-build.sh against throwaway git repositories.
#
#   bash tools/vercel/ignore-build.test.sh
set -u

SCRIPT="$(cd "$(dirname "$0")" && pwd)/ignore-build.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0

repo() {
  local dir="$WORK/$1"
  mkdir -p "$dir" && cd "$dir" || exit 1
  git init -q
  git config user.email t@example.invalid
  git config user.name test
  mkdir -p apps/web apps/api docs
  echo a > apps/web/a.ts; echo a > apps/api/a.ts; echo a > docs/a.md
  git add -A && git commit -qm base
}

expect() {
  local want="$1" name="$2" env="$3" got
  VERCEL_ENV="$env" bash "$SCRIPT" >/dev/null
  got=$?
  if [ "$got" = "$want" ]; then echo "ok   $name"; else echo "FAIL $name: exit $got, want $want"; failures=$((failures + 1)); fi
}

repo docs-only;  echo b > docs/a.md;      git commit -qam docs; expect 0 "preview, docs-only commit: skip" preview
repo api-only;   echo b > apps/api/a.ts;  git commit -qam api;  expect 0 "preview, API-only commit: skip" preview
repo web;        echo b > apps/web/a.ts;  git commit -qam web;  expect 1 "preview, web commit: build" preview
repo spec;       mkdir -p libs/api-specs; echo a > libs/api-specs/s.yaml; git add -A; git commit -qm spec; expect 1 "preview, spec commit: build" preview
repo lock;       echo '{}' > package-lock.json; git add -A; git commit -qm lock; expect 1 "preview, lockfile commit: build" preview
repo prod;       echo b > docs/a.md;      git commit -qam docs; expect 1 "production, docs-only commit: build" production
repo first;                                                     expect 1 "preview, no parent commit: build" preview

[ "$failures" -eq 0 ] || { echo "$failures failing case(s)"; exit 1; }
echo "all cases pass"
