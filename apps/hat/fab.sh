#!/usr/bin/env bash
# Writes JLCPCB's order files for the HAT into build/fab/: a zip of the Gerbers and drill files,
# the BOM CSV and the placement (CPL) CSV. Runs KiCad's design rule check first and stops on any
# error, unrouted connections included, unless ALLOW_UNROUTED=1 (a dry run before routing).
set -euo pipefail
cd "$(dirname "$0")"

KICAD_CLI="${KICAD_CLI:-kicad-cli}"
PCB=kicad/meatgeek-hat.kicad_pcb
OUT=build/fab
quiet() { grep -v '^Fontconfig' >&2; }
rm -rf "$OUT"
mkdir -p "$OUT/gerbers"

echo "== design rule check"
if ! "$KICAD_CLI" pcb drc --severity-error --exit-code-violations --schematic-parity \
    --output build/drc.rpt "$PCB" 2> >(quiet); then
  if [ "${ALLOW_UNROUTED:-0}" = 1 ] && ! grep -E '^\[' build/drc.rpt | grep -qv '^\[unconnected_items\]'; then
    echo "only unrouted connections (ALLOW_UNROUTED=1)"
  else
    cat build/drc.rpt; echo "DRC found errors"; exit 1
  fi
fi

echo "== Gerbers and drill"
"$KICAD_CLI" pcb export gerbers --output "$OUT/gerbers/" \
  --layers F.Cu,B.Cu,F.Paste,B.Paste,F.SilkS,B.SilkS,F.Mask,B.Mask,Edge.Cuts \
  --subtract-soldermask --no-netlist --use-drill-file-origin "$PCB" 2> >(quiet)
"$KICAD_CLI" pcb export drill --output "$OUT/gerbers/" --format excellon --drill-origin plot \
  --excellon-units mm --excellon-zeros-format decimal --generate-map --map-format gerberx2 \
  "$PCB" 2> >(quiet)
(cd "$OUT/gerbers" && zip -q -r ../meatgeek-hat-gerbers.zip .)

echo "== BOM"
cp bom/meatgeek-hat-bom.csv "$OUT/meatgeek-hat-bom.csv"

echo "== placement (CPL)"
"$KICAD_CLI" pcb export pos --output build/pos.csv --format csv --units mm --side both \
  --exclude-dnp --use-drill-file-origin "$PCB" 2> >(quiet)
python3 -m hat.cpl build/pos.csv "$OUT/meatgeek-hat-cpl.csv"

ls -1 "$OUT"
echo "== fab files in apps/hat/$OUT"
