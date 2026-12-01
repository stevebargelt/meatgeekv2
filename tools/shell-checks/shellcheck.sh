#!/usr/bin/env bash
#
# Runs shellcheck on every tracked *.sh at severity warning, as the
# `shellcheck` job in ci.yml does. Deliberate exceptions are inline
# `disable=` directives, each with its reason on the same line.
#
# No comment in this file may start with the word "shellcheck" unless it is a
# directive: shellcheck parses such a comment as one and fails with SC1073,
# and this script checks itself.
#
#   bash tools/shell-checks/shellcheck.sh
#
# Skips tools/no-real-time/test/fixtures/: fragments that exist to trip the
# no-real-time guard's rules, never run.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
command -v shellcheck >/dev/null 2>&1 || {
  echo "shellcheck.sh: shellcheck is not on PATH (CI pins the version; see docs/development/ci-cd.md)" >&2
  exit 2
}
shellcheck --version | sed -n 2p

cd "$ROOT"
git ls-files -z '*.sh' ':!tools/no-real-time/test/fixtures/' | xargs -0 shellcheck --severity=warning
echo "shellcheck.sh: clean"
