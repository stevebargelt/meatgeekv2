#!/usr/bin/env bash
#
# workflows.sh: actionlint and zizmor on .github/workflows/ (ci.yml's
# workflow-lint job).
#
#   bash tools/shell-checks/workflows.sh
#
# actionlint reads .github/actionlint.yaml and runs shellcheck on each run:
# script at severity warning (the same bar as shellcheck.sh). zizmor reads
# .github/zizmor.yml and runs offline, so the result depends only on the tree.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
for tool in actionlint zizmor shellcheck; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "workflows.sh: $tool is not on PATH (CI pins the version; see docs/development/ci-cd.md)" >&2
    exit 2
  }
done

cd "$ROOT"
echo "actionlint $(actionlint -version | head -n 1)"
SHELLCHECK_OPTS="--severity=warning" actionlint
zizmor --version
zizmor --offline --config .github/zizmor.yml .github/workflows
echo "workflows.sh: clean"
