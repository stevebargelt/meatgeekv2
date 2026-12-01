#!/usr/bin/env bash
# Writes one STL and one 3MF per printable part into apps/case/build/ (git-ignored), each laid flat
# on the bed. Needs uv; makes its own .venv (venv.sh).
set -euo pipefail
cd "$(dirname "$0")"

bash venv.sh
rm -rf build
.venv/bin/python -m case.build build
echo "== print files in apps/case/build"
