#!/usr/bin/env bash
# Makes apps/case/.venv: Python 3.13 with the CadQuery pinned in requirements.txt, through uv. The
# machine's own python3 does not matter (macOS's 3.15 has no CadQuery wheels): uv fetches 3.13 when it
# is missing. check.sh and build.sh run it first; on a second run it changes nothing.
set -euo pipefail
cd "$(dirname "$0")"

PYTHON_VERSION=3.13
command -v uv >/dev/null 2>&1 || {
  echo "case: uv is not on PATH (macOS: brew install uv; see https://docs.astral.sh/uv/)" >&2
  exit 2
}
have=""
# A .venv whose Python no longer runs (its uv-managed interpreter was removed) is rebuilt, not fatal.
if [ -x .venv/bin/python ]; then
  have=$(.venv/bin/python -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null) || have=""
fi
if [ "$have" != "$PYTHON_VERSION" ]; then
  rm -rf .venv
  uv venv --quiet --python "$PYTHON_VERSION" .venv
fi
uv pip sync --quiet --python .venv/bin/python requirements.txt
