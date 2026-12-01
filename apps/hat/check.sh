#!/usr/bin/env bash
# Regenerates the HAT schematic and netlist, runs the netlist, board and CPL tests, checks that KiCad
# saves the board and project unchanged (roundtrip.py), runs KiCad's electrical rules check, and writes
# the JLCPCB BOM. Exits non-zero on any failure or any ERC error. Needs KiCad 10.
set -euo pipefail
cd "$(dirname "$0")"

KICAD_CLI="${KICAD_CLI:-kicad-cli}"
KICAD_PYTHON="${KICAD_PYTHON:-/Applications/KiCad/KiCad.app/Contents/Frameworks/Python.framework/Versions/Current/bin/python3}"
[ -x "$KICAD_PYTHON" ] || KICAD_PYTHON=python3  # Ubuntu and the kicad/kicad image: the system Python has pcbnew
SCH=kicad/meatgeek-hat.kicad_sch
mkdir -p build bom

echo "== generate schematic"
python3 generate.py

echo "== export netlist"
"$KICAD_CLI" sch export netlist --output build/meatgeek-hat.net "$SCH" 2> >(grep -v '^Fontconfig' >&2)

echo "== tests (netlist, board, CPL)"
python3 -m unittest discover -s tests -v

echo "== KiCad round trip: saving the board and project changes neither"
"$KICAD_PYTHON" roundtrip.py 2> >(grep -v -e '^Fontconfig' -e 'create wxApp' >&2 || true)

echo "== electrical rules check"
"$KICAD_CLI" sch erc --severity-error --exit-code-violations --output build/erc.rpt "$SCH" \
  2> >(grep -v '^Fontconfig' >&2) || { cat build/erc.rpt; echo "ERC found errors"; exit 1; }
grep -E 'ERC messages' build/erc.rpt

echo "== BOM"
"$KICAD_CLI" sch export bom --output bom/meatgeek-hat-bom.csv \
  --fields 'Value,Reference,Footprint,${QUANTITY},LCSC,JLC Class,MPN' \
  --labels 'Comment,Designator,Footprint,Quantity,LCSC Part #,JLC Class,MPN' \
  --group-by 'Value,Footprint,LCSC' --ref-range-delimiter '' --exclude-dnp \
  "$SCH" 2> >(grep -v '^Fontconfig' >&2)
cat bom/meatgeek-hat-bom.csv
echo "== all checks passed"
