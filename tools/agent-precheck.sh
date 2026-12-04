#!/usr/bin/env bash
# The checks to run before every push: lint, test, typecheck and build for every
# Nx project the branch changes (compared with origin/main, uncommitted and
# untracked files included, so it can run before the first commit), the lint
# baseline over every TypeScript project (a change to one project's types can
# clear or add a violation in another), the no-real-time guard and Prettier on
# the files the branch changes (tools/format-check/check-changed.sh). CI runs more
# (Go, Terraform, iOS); AGENTS.md lists those.
#
#   bash tools/agent-precheck.sh
set -euo pipefail
cd "$(dirname "$0")/.."
git fetch -q origin main
npx nx affected -t lint test typecheck build --base=origin/main
node tools/lint-baseline/run-tests.mjs
# web and web-e2e import api-specs' generated types; without them their
# type-aware counts shift. nx affected above writes them only when web is affected.
npx nx run api-specs:generate-types
node tools/lint-baseline/check.mjs
node tools/no-real-time/check.mjs
bash tools/format-check/check-changed.sh origin/main
echo "agent-precheck: passed"
