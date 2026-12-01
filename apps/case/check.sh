#!/usr/bin/env bash
# Lints the case's Python with ruff and runs its tests: the board reader, every part against the HAT's board file, the bed fit and a
# watertight STL per part. Exits non-zero on any failure. Needs uv; makes its own .venv (venv.sh).
set -euo pipefail
cd "$(dirname "$0")"

echo "== Python 3.13 and CadQuery (venv.sh)"
bash venv.sh
.venv/bin/python -c 'import cadquery, sys; print("python", sys.version.split()[0], "cadquery", cadquery.__version__)'

echo "== lint (ruff, pinned in requirements.txt; settings in ruff.toml)"
.venv/bin/ruff check .

echo "== tests"
.venv/bin/python -m unittest discover -s tests -v
echo "== all checks passed"
