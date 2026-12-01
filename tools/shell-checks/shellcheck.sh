#!/usr/bin/env bash
#
# shellcheck.sh: shellcheck every tracked *.sh at severity warning (ci.yml's
# shellcheck job). Deliberate exceptions are inline `# shellcheck disable=`
# directives, each with its reason on the same line.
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
