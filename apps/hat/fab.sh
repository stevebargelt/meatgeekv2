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
rm -f build/drc.rpt
if ! "$KICAD_CLI" pcb drc --severity-error --exit-code-violations --schematic-parity \
    --output build/drc.rpt "$PCB" 2> >(quiet); then
  [ -s build/drc.rpt ] || { echo "DRC wrote no report"; exit 1; }
  # Every violation line starts with "[<type>]"; count the ones that are not unrouted connections.
  others=$(awk '/^\[/ && !/^\[unconnected_items\]/ { n++ } END { print n + 0 }' build/drc.rpt)
  if [ "${ALLOW_UNROUTED:-0}" = 1 ] && [ "$others" = 0 ]; then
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

echo "== placement (CPL) and BOM: top-side surface-mount parts only"
"$KICAD_CLI" pcb export pos --output build/pos.csv --format csv --units mm --side front \
  --smd-only --exclude-dnp --use-drill-file-origin "$PCB" 2> >(quiet)
python3 -m hat.cpl build/pos.csv bom/meatgeek-hat-bom.csv \
  "$OUT/meatgeek-hat-cpl.csv" "$OUT/meatgeek-hat-bom.csv"

ls -1 "$OUT"
echo "== fab files in apps/hat/$OUT"
