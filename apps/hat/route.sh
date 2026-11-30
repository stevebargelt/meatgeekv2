#!/usr/bin/env bash
# Places and routes the HAT (#388): place.py puts every part where the spec says, Freerouting routes
# the board headless, and route.py imports its session, adds GND stitching vias, pours GND on both
# copper layers and joins any copper left apart with tracks of its own. Then the design rule check must
# report no errors and no unrouted connection. Needs Java 21+ and the KiCad that last saved the board
# (10; KICAD_CLI and KICAD_PYTHON point at another install).
# It rewrites kicad/meatgeek-hat.kicad_pcb; commit it after a look at the renders (render.sh).
set -euo pipefail
cd "$(dirname "$0")"

FREEROUTING_VERSION=2.1.0
FREEROUTING_SHA256=2c07d58f75dac03782664081e7a58b41c25400d871a9fcf166a2ea6fe60d5def
KICAD_CLI="${KICAD_CLI:-kicad-cli}"
KICAD_PYTHON="${KICAD_PYTHON:-/Applications/KiCad/KiCad.app/Contents/Frameworks/Python.framework/Versions/Current/bin/python3}"
[ -x "$KICAD_PYTHON" ] || KICAD_PYTHON=python3  # Ubuntu: the system Python has pcbnew
quiet() { grep -v -e '^Fontconfig' -e 'create wxApp' >&2 || true; }

OUT=build/route
JAR="build/freerouting-$FREEROUTING_VERSION.jar"
mkdir -p "$OUT"
if [ ! -f "$JAR" ]; then
  echo "== download Freerouting $FREEROUTING_VERSION"
  curl -fsSL -o "$JAR.part" \
    "https://github.com/freerouting/freerouting/releases/download/v$FREEROUTING_VERSION/freerouting-$FREEROUTING_VERSION.jar"
  echo "$FREEROUTING_SHA256  $JAR.part" | shasum -a 256 -c - >/dev/null
  mv "$JAR.part" "$JAR"
fi

echo "== place"
"$KICAD_PYTHON" place.py 2> >(quiet)

echo "== route (Freerouting $FREEROUTING_VERSION, about 10 minutes)"
rm -f "$OUT/board.dsn" "$OUT/board.ses"
"$KICAD_PYTHON" route.py export "$OUT/board.dsn" 2> >(quiet)
java -Djava.awt.headless=true -jar "$JAR" -de "$OUT/board.dsn" -do "$OUT/board.ses" \
  --gui.enabled=false > "$OUT/freerouting.log" 2>&1 \
  || { tail -20 "$OUT/freerouting.log"; echo "Freerouting failed"; exit 1; }
[ -s "$OUT/board.ses" ] || { tail -20 "$OUT/freerouting.log"; echo "Freerouting wrote no session"; exit 1; }

echo "== import the routes, stitch and pour GND, join what is left"
"$KICAD_PYTHON" route.py import "$OUT/board.ses" 2> >(quiet)

echo "== design rule check"
"$KICAD_CLI" pcb drc --severity-error --exit-code-violations --schematic-parity \
  --output "$OUT/drc.rpt" kicad/meatgeek-hat.kicad_pcb 2> >(quiet) \
  || { cat "$OUT/drc.rpt"; echo "DRC found errors or unrouted connections"; exit 1; }
grep -E '^\*\* Found' "$OUT/drc.rpt"
echo "== routed: kicad/meatgeek-hat.kicad_pcb"
