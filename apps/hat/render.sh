#!/usr/bin/env bash
# Draws the board for a review without KiCad (#388): top and bottom 3D renders and a plot of the
# copper layers, written to images/ and committed with the board.
set -euo pipefail
cd "$(dirname "$0")"

KICAD_CLI="${KICAD_CLI:-kicad-cli}"
PCB=kicad/meatgeek-hat.kicad_pcb
quiet() { grep -v -e '^Fontconfig' >&2 || true; }
mkdir -p images build/render

for side in top bottom; do
  "$KICAD_CLI" pcb render --side "$side" --width 1600 --height 1400 --quality high \
    --background opaque --output "images/board-$side.png" "$PCB" 2> >(quiet) >/dev/null
done
# Both copper layers with the outline, front red and back blue, as KiCad draws them.
"$KICAD_CLI" pcb export svg --layers F.Cu,B.Cu,Edge.Cuts --mode-single --fit-page-to-board \
  --exclude-drawing-sheet --output build/render/copper.svg "$PCB" 2> >(quiet) >/dev/null
if command -v rsvg-convert >/dev/null; then
  rsvg-convert -w 1600 -b white -o images/board-copper.png build/render/copper.svg
else
  qlmanage -t -s 1600 -o build/render build/render/copper.svg >/dev/null 2>&1
  mv build/render/copper.svg.png images/board-copper.png
fi
ls -1 images
