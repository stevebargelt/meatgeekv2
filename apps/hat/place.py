"""Places every part that layout.py left beside the board, and keeps copper off the standoffs (#388).

Run it with KiCad's Python (it needs `pcbnew`), from any directory; route.sh runs it first:

  macOS:  /Applications/KiCad/KiCad.app/Contents/Frameworks/Python.framework/Versions/Current/bin/python3 place.py
  Ubuntu: python3 place.py

It moves only the parts in PLACEMENT; the outline, H1-H4, J1, the jacks, SW1, D6 and the vent stay where
layout.py put them. It removes every track, via and GND zone, so route.sh can route the board afresh,
and adds a rule area around each M2.5 hole: no tracks, vias or copper pour within 3 mm of its edge.
It also prints the legends that name each header's pins and JP1's two positions on the silkscreen.
Coordinates are board millimetres from the outline's top-left corner, y down, as in layout.py.

The board, left to right: the SMOKER and FOOD 1 parts sit left of the vent, FOOD 2-4 and U1 right of
it, since FOOD 1 and FOOD 2's jacks sit right behind the vent. The display parts sit by J1's I2C pins
in the top-left corner, the e-ink and spare ADC headers on the right-hand edge, the DNP EEPROM by
J1's ID pins.
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

import pcbnew

HERE = Path(__file__).resolve().parent
BOARD = HERE / "kicad" / "meatgeek-hat.kicad_pcb"
OX, OY = 100.0, 60.0  # layout.py's board origin on the sheet
HOLES = [(3.5, 3.5), (61.5, 3.5), (3.5, 52.5), (61.5, 52.5)]
STANDOFF_KEEPOUT = 2.7 / 2 + 3.0  # the hole's radius plus 3 mm for the standoff and screw head
KEEPOUT_PREFIX = "Standoff"
# J1's outer pad edges (pins 1, 2 at x 8.37 and 39, 40 at x 56.63, 1.7 mm pads) less 0.2 mm clearance
J1_LEFT, J1_RIGHT = 8.37 - 0.85 - 0.2, 56.63 + 0.85 + 0.2

# Each Port's block: two columns behind its jack (x of the left and right column), two rows.
# Rows: the TVS diode and divider resistor by the jack, the filter cap and series resistor above.
# The rows sit 2 mm above the jacks' labels (layout.py's SMOKER, FOOD 1-4 at y 40.5), so the labels
# overlap no pad; the parts' own references are hidden, so the labels overlap no text either.
ROW_JACK, ROW_ADC = 37.6, 34.4
PORT_BLOCKS = {  # jack: (divider, series, cap, TVS, left column x)
    "J2": ("R1", "R2", "C5", "D1", 10.2),
    "J3": ("R3", "R4", "C6", "D2", 14.3),
    "J4": ("R5", "R6", "C7", "D3", 36.0),
    "J5": ("R7", "R8", "C8", "D4", 41.0),
    "J6": ("R9", "R10", "C9", "D5", 51.0),
}
COLUMN = 1.8

# ref: (x, y, rotation in degrees) of the footprint's origin. A pin header's origin is pin 1; at 0
# degrees its pins run down, at 90 to the right. Every other footprint's origin is its centre.
PLACEMENT = {
    # U1 turned so CH0-CH7 (pins 1-8) face the Ports, left to right, and the SPI pins face J1
    "U1": (46.0, 25.5, 90),
    "C3": (41.8, 19.6, 90), "C4": (43.6, 19.6, 90),  # VDD and VREF decoupling, by pins 16 and 15
    "FB1": (37.6, 21.0, 90), "C1": (37.6, 25.2, 90), "C2": (37.6, 29.2, 90),  # the +3V3A filter
    # display: level shifters and pull-ups by J1's SDA/SCL (pins 3, 5); the supply jumper on the left
    # edge just below J1's 5V pins (2, 4), pin 1 (+5V) nearest them, its pins running left; the I2C
    # header on the same edge below the LED
    "JP1": (8.2, 9.8, 270),
    "J8": (2.0, 33.5, 0),
    "Q1": (13.5, 9.8, 0), "Q2": (17.5, 9.8, 0),
    "R11": (13.5, 13.6, 0), "R12": (17.5, 13.6, 0),
    "R13": (5.0, 28.0, 90),  # beside D6
    # headers on the right-hand edge: e-ink by J1's SPI end, the spare ADC channels by U1
    "J9": (62.5, 10.0, 0),
    "J7": (62.5, 32.0, 0),
    # DNP HAT ID EEPROM, by J1's ID_SD and ID_SC (pins 27, 28)
    "U2": (51.0, 11.5, 0), "C10": (51.0, 15.8, 0),
    "R14": (43.6, 10.5, 90), "R15": (45.4, 10.5, 90), "R16": (44.5, 14.0, 0),
}
for _jack, (_div, _ser, _cap, _tvs, _x) in PORT_BLOCKS.items():
    PLACEMENT[_tvs] = (_x, ROW_JACK, 90)
    PLACEMENT[_div] = (_x + COLUMN, ROW_JACK, 90)
    PLACEMENT[_cap] = (_x, ROW_ADC, 90)
    PLACEMENT[_ser] = (_x + COLUMN, ROW_ADC, 90)
# Parts whose reference is not printed: each Port block's resistors, cap and TVS diode. They sit
# too close for a readable reference, and the jack's label names the block.
HIDDEN_REFERENCES = {r for _div, _ser, _cap, _tvs, _x in PORT_BLOCKS.values() for r in (_div, _ser, _cap, _tvs)}
# ref: (x, y) of the printed reference, where the footprint's default runs off the board or onto a label
REFERENCE_AT = {"JP1": (5.66, 7.3), "J8": (2.0, 43.6), "J7": (62.5, 44.4)}

# Silkscreen legends that name the header pins and the jumper's positions: (text, x, y, justify).
# justify: -1 left (the text starts at x), 0 centred, 1 right (it ends at x).
LEGEND_SIZE = 0.8
J8_PINS = ["GND", "VCC", "SDA", "SCL"]
J9_PINS = ["VCC", "GND", "DIN", "CLK", "CS", "DC", "RST", "BUSY"]
J7_PINS = ["CH5", "CH6", "CH7", "3V3", "GND"]
PITCH = 2.54
LEGENDS = (
    [("5V", 8.2, 7.3, 0), ("3V3", 3.12, 7.3, 0)]  # JP1's pin 1 (+5V) and pin 3 (+3V3)
    + [(t, 3.7, 33.5 + i * PITCH, -1) for i, t in enumerate(J8_PINS)]
    + [(t, 60.7, 10.0 + i * PITCH, 1) for i, t in enumerate(J9_PINS)]
    + [(t, 60.7, 32.0 + i * PITCH, 1) for i, t in enumerate(J7_PINS)]
)
# layout.py's own silkscreen text; place.py replaces every other board text on F.SilkS
LAYOUT_TEXTS = {"LED", "BTN", "SMOKER", "FOOD 1", "FOOD 2", "FOOD 3", "FOOD 4"}


def mm(x, y):
    return pcbnew.VECTOR2I(pcbnew.FromMM(OX + x), pcbnew.FromMM(OY + y))


def add_legend(board, text, x, y, justify):
    t = pcbnew.PCB_TEXT(board)
    t.SetText(text)
    t.SetLayer(pcbnew.F_SilkS)
    t.SetTextSize(pcbnew.VECTOR2I(pcbnew.FromMM(LEGEND_SIZE), pcbnew.FromMM(LEGEND_SIZE)))
    t.SetTextThickness(pcbnew.FromMM(0.15))
    t.SetHorizJustify({-1: pcbnew.GR_TEXT_H_ALIGN_LEFT, 0: pcbnew.GR_TEXT_H_ALIGN_CENTER,
                       1: pcbnew.GR_TEXT_H_ALIGN_RIGHT}[justify])
    t.SetPosition(mm(x, y))
    board.Add(t)


def add_standoff_keepout(board, i, x, y):
    z = pcbnew.ZONE(board)
    z.SetIsRuleArea(True)
    z.SetDoNotAllowTracks(True)
    z.SetDoNotAllowVias(True)
    z.SetDoNotAllowZoneFills(True)
    # J1's pins 1 and 2 sit inside H1's circle, and the jacks' courtyards cross H3 and H4's (#387)
    z.SetDoNotAllowPads(False)
    z.SetDoNotAllowFootprints(False)
    z.SetLayerSet(pcbnew.LSET.AllCuMask())
    z.SetZoneName(f"{KEEPOUT_PREFIX} H{i + 1}: no copper")
    for k in range(32):
        a = 2 * math.pi * k / 32
        # the polygon's edges lie outside the circle: its vertices sit on a slightly larger one
        r = STANDOFF_KEEPOUT / math.cos(math.pi / 32)
        px = x + r * math.cos(a)
        # J1's end pins (1, 2 by H1; 39, 40 by H2) sit 5 mm from the hole, inside the ring: the
        # Pi fixes them. The ring stops short of them so tracks can reach them.
        px = min(px, J1_LEFT) if x < 32.5 else max(px, J1_RIGHT)
        z.AppendCorner(mm(px, y + r * math.sin(a)), -1)
    board.Add(z)


def main():
    board = pcbnew.LoadBoard(str(BOARD))
    fps = {fp.GetReference(): fp for fp in board.GetFootprints()}
    missing = sorted(set(PLACEMENT) - set(fps))
    if missing:
        sys.exit(f"not on the board: {', '.join(missing)}")
    for ref, (x, y, rot) in PLACEMENT.items():
        fp = fps[ref]
        if fp.IsFlipped():
            fp.Flip(fp.GetPosition(), pcbnew.FLIP_DIRECTION_TOP_BOTTOM)
        fp.SetOrientationDegrees(rot)
        fp.SetPosition(mm(x, y))
        fp.Reference().SetVisible(ref not in HIDDEN_REFERENCES)
        if ref in REFERENCE_AT:
            fp.Reference().SetPosition(mm(*REFERENCE_AT[ref]))
            fp.Reference().SetTextAngleDegrees(0)  # read across the board, as the legends are
    unplaced = sorted(r for r, fp in fps.items()
                      if pcbnew.ToMM(fp.GetPosition().x) - OX > 65.0 and r not in PLACEMENT)
    if unplaced:
        sys.exit(f"no placement for: {', '.join(unplaced)}")

    # Pick everything first: after a Remove, KiCad 10's Python hands back the board's lists as bare SWIG objects
    stale = list(board.GetTracks())
    stale += [z for z in board.Zones()
              if z.GetNetname() == "GND" or z.GetZoneName().startswith(KEEPOUT_PREFIX)]
    stale += [d for d in board.GetDrawings() if isinstance(d, pcbnew.PCB_TEXT)
              and d.GetLayer() == pcbnew.F_SilkS and d.GetText() not in LAYOUT_TEXTS]
    for item in stale:
        board.Remove(item)
    for legend in LEGENDS:
        add_legend(board, *legend)
    for i, (x, y) in enumerate(HOLES):
        add_standoff_keepout(board, i, x, y)
    pcbnew.SaveBoard(str(BOARD), board)
    print(f"placed {len(PLACEMENT)} parts in {BOARD.relative_to(HERE)}")


if __name__ == "__main__":
    main()
