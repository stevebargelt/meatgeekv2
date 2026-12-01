"""Writes the starting point of the HAT board, kicad/meatgeek-hat.kicad_pcb, from the netlist.

Run it once with KiCad's Python (it needs the `pcbnew` module), after ./check.sh has exported the
netlist. It never overwrites a board a person has worked on unless given --force.

  macOS:  /Applications/KiCad/KiCad.app/Contents/Frameworks/Python.framework/Versions/Current/bin/python3 layout.py
  Ubuntu: python3 layout.py

What it places (issue #387): the 65 x 56.5 mm outline, the four M2.5 Pi 4 holes, the 2x20 socket on
the underside where it mates with the Pi, the five jacks on the far long edge with silkscreen labels,
the button and status LED on the left-hand (microSD) edge, and a keep-out with vent slots over the Pi 4's SoC.
Every other part waits beside the board, grouped, with its connections unrouted. It also writes
JLCPCB's 2-layer design rules and the Power and Analog net classes into kicad/meatgeek-hat.kicad_pro.
"""

from __future__ import annotations

import json
import math
import os
import sys
from pathlib import Path

import pcbnew

sys.path.insert(0, str(Path(__file__).resolve().parent))
from hat.sexpr import child, children, parse, value  # noqa: E402

HERE = Path(__file__).resolve().parent
BOARD = HERE / "kicad" / "meatgeek-hat.kicad_pcb"
PROJECT = HERE / "kicad" / "meatgeek-hat.kicad_pro"
NETLIST = HERE / "build" / "meatgeek-hat.net"

# Board origin on the drawing sheet; every other coordinate is from the outline's top-left corner.
OX, OY = 100.0, 60.0
W, H = 65.0, 56.5
HOLES = [(3.5, 3.5), (61.5, 3.5), (3.5, 52.5), (61.5, 52.5)]
PIN1 = (32.5 - 9.5 * 2.54, 3.5 + 1.27)  # J1 pin 1: inner row, left; pin 2 is by the edge
PIN2 = (32.5 - 9.5 * 2.54, 3.5 - 1.27)
PORTS = ["SMOKER", "FOOD 1", "FOOD 2", "FOOD 3", "FOOD 4"]
# The CUI SJ1-3533NG (9.3 mm wide). In its footprint the barrel points to -y, centred 0.9 mm right
# of the origin, and the body's front face is 1.32 mm in front of the origin. Turned 180 degrees,
# the body's face sits on the far edge and the barrel stands out past it. At a 10 mm pitch the
# end jacks clear the corner holes.
JACK_PITCH = 10.0
JACK_BARREL_X = 0.9
JACK_FACE = 1.32
# SW1, the PTS645 right-angle switch: its plunger points to -y, tip at y = -3.15, centred at
# x = 2.25. Turned 90 degrees it points at the left (microSD) edge, away from the Pi 4's USB and
# Ethernet ports, which stand beside the right-hand edge at the HAT's height.
SW_PLUNGER_TIP, SW_CENTRE, SW_RECESS, SW_Y = 3.15, 2.25, 0.85, 20.0
# The Pi 4's SoC lid spans x 21.75-36.75, y 16.0-31.0 in board coordinates (centre 29.25, 23.5), from
# the Pi 4 mechanical drawing and its DXF:
#   https://datasheets.raspberrypi.com/rpi4/raspberry-pi-4-mechanical-drawing.pdf
#   https://datasheets.raspberrypi.com/rpi4/raspberry-pi-4-mechanical-drawing.dxf
# The keep-out is the lid and 1.5 mm round it; four 1.5 mm slots, 4 mm apart, cover the lid's middle
# 13.5 x 13 mm (#457).
SOC_LID = (21.75, 16.0, 36.75, 31.0)
SOC_KEEPOUT = (20.25, 14.5, 38.25, 32.5)
VENT_SLOTS = [(x, 17.0, x + 1.5, 30.0) for x in (22.5, 26.5, 30.5, 34.5)]
CORNER_RADIUS = 3.0  # the Raspberry Pi HAT mechanical drawing's corner radius

# JLCPCB 2-layer, 1.6 mm, 1 oz: their published minimums, rounded up a little.
RULES = {
    "min_clearance": 0.127,
    "min_track_width": 0.127,
    "min_via_annular_width": 0.13,
    "min_via_diameter": 0.5,
    "min_through_hole_diameter": 0.3,
    "min_hole_to_hole": 0.5,
    "min_hole_clearance": 0.25,
    "min_copper_edge_clearance": 0.3,
    "min_silk_clearance": 0.0,
    "min_text_height": 0.8,
    "min_text_thickness": 0.15,
    "min_microvia_diameter": 0.2,
    "min_microvia_drill": 0.1,
}
NETCLASS_BASE = {"bus_width": 12, "diff_pair_gap": 0.25, "diff_pair_via_gap": 0.25,
                 "diff_pair_width": 0.2, "line_style": 0, "microvia_diameter": 0.3,
                 "microvia_drill": 0.1, "pcb_color": "rgba(0, 0, 0, 0.000)", "priority": 0,
                 "schematic_color": "rgba(0, 0, 0, 0.000)", "wire_width": 6}
NETCLASSES = [
    {"name": "Default", "clearance": 0.2, "track_width": 0.25, "via_diameter": 0.6, "via_drill": 0.3,
     "priority": 2147483647},
    {"name": "Power", "clearance": 0.2, "track_width": 0.5, "via_diameter": 0.8, "via_drill": 0.4,
     "priority": 0},
    {"name": "Analog", "clearance": 0.3, "track_width": 0.3, "via_diameter": 0.6, "via_drill": 0.3,
     "priority": 1},
    # the SPI clock keeps 0.3 mm from every other net, not only from the Analog class (#457). 0.5 mm
    # left Freerouting's and route.py's tracks short of it in 43 places.
    {"name": "Clock", "clearance": 0.3, "track_width": 0.25, "via_diameter": 0.6, "via_drill": 0.3,
     "priority": 2},
]
PATTERNS = [("Power", n) for n in ("GND", "+3V3", "+5V", "DISP_VCC")] + \
    [("Analog", n) for n in ("+3V3A", "*_NODE", "*_ADC", "ADC_CH*")] + [("Clock", "SPI0_SCLK")]


def mm(x, y):
    return pcbnew.VECTOR2I(pcbnew.FromMM(OX + x), pcbnew.FromMM(OY + y))


def footprint_dirs():
    env = os.environ.get("KICAD10_FOOTPRINT_DIR") or os.environ.get("KICAD9_FOOTPRINT_DIR")
    candidates = [env] if env else []
    candidates += ["/Applications/KiCad/KiCad.app/Contents/SharedSupport/footprints",
                   "/usr/share/kicad/footprints", "/usr/local/share/kicad/footprints"]
    for c in candidates:
        if c and Path(c).is_dir():
            return Path(c)
    sys.exit("KiCad footprint libraries not found; set KICAD10_FOOTPRINT_DIR")


def read_netlist():
    tree = parse(NETLIST.read_text())
    parts = []
    for comp in children(child(tree, "components"), "comp"):
        props = {value(p, "name"): value(p, "value") for p in children(comp, "property")}
        fields = {}
        for f in children(child(comp, "fields") or [], "field"):
            fields[value(f, "name")] = f[2] if len(f) > 2 else ""
        parts.append({"ref": value(comp, "ref"), "value": value(comp, "value"),
                      "footprint": value(comp, "footprint"), "fields": fields,
                      "dnp": "dnp" in props,
                      # in_bom=False in hat/circuit.py: a hand-soldered part (#387) that JLCPCB
                      # neither supplies nor places, so it stays out of the CPL and its BOM
                      "hand_soldered": "exclude_from_bom" in props})
    pins = {}
    for net in children(child(tree, "nets"), "net"):
        for node in children(net, "node"):
            pins[(value(node, "ref"), value(node, "pin"))] = value(net, "name").lstrip("/")
    return parts, pins


def load(libs: Path, lib_id: str):
    lib, name = lib_id.split(":")
    fp = pcbnew.FootprintLoad(str(libs / f"{lib}.pretty"), name)
    if fp is None:
        sys.exit(f"footprint {lib_id} not found in {libs}")
    fp.SetFPID(pcbnew.LIB_ID(lib, name))
    return fp


def new_footprint(libs, part):
    """part's footprint with its reference, value, BOM fields and DNP, BOM and placement flags."""
    fp = load(libs, part["footprint"])
    fp.SetReference(part["ref"])
    fp.SetValue(part["value"])
    for k, v in part["fields"].items():
        if k not in ("Footprint", "Datasheet", "Description") and v:
            fp.SetField(k, v)
            fp.GetField(k).SetVisible(False)  # data for the BOM, not silkscreen
    fp.SetDNP(part["dnp"])
    # as the symbol says, so schematic parity agrees (#457); fab.sh's exports leave DNP parts out
    fp.SetExcludedFromBOM(part["hand_soldered"])
    fp.SetExcludedFromPosFiles(part["dnp"] or part["hand_soldered"])
    return fp


def pad_at(fp, number):
    p = next(p for p in fp.Pads() if p.GetNumber() == number).GetPosition()
    return pcbnew.ToMM(p.x) - OX, pcbnew.ToMM(p.y) - OY


def place_header(fp):
    """Flips the socket to the underside and turns it until pins 1 and 2 land on the Pi's."""
    fp.Flip(fp.GetPosition(), pcbnew.FLIP_DIRECTION_TOP_BOTTOM)
    for deg in (0, 90, 180, 270):
        fp.SetOrientationDegrees(deg)
        fp.SetPosition(mm(0, 0))
        x1, y1 = pad_at(fp, "1")
        fp.SetPosition(mm(PIN1[0] - x1, PIN1[1] - y1))
        x2, y2 = pad_at(fp, "2")
        if abs(x2 - PIN2[0]) < 1e-3 and abs(y2 - PIN2[1]) < 1e-3:
            return
    sys.exit("could not orient J1 onto the Pi header")


def add_line(board, a, b, layer=pcbnew.Edge_Cuts):
    s = pcbnew.PCB_SHAPE(board)
    s.SetShape(pcbnew.SHAPE_T_SEGMENT)
    s.SetStart(mm(*a))
    s.SetEnd(mm(*b))
    s.SetLayer(layer)
    s.SetWidth(pcbnew.FromMM(0.05))
    board.Add(s)


def add_arc(board, start, mid, end):
    s = pcbnew.PCB_SHAPE(board)
    s.SetShape(pcbnew.SHAPE_T_ARC)
    s.SetArcGeometry(mm(*start), mm(*mid), mm(*end))
    s.SetLayer(pcbnew.Edge_Cuts)
    s.SetWidth(pcbnew.FromMM(0.05))
    board.Add(s)


def add_outline(board):
    """The W x H outline with CORNER_RADIUS corners, and the vent slots."""
    r = CORNER_RADIUS
    for a, b in (((0, H - r), (0, r)), ((r, 0), (W - r, 0)), ((W, r), (W, H - r)), ((W - r, H), (r, H))):
        add_line(board, a, b)
    d = r * (1 - math.sqrt(0.5))
    for (cx, cy), (sx, sy) in (((r, r), (-1, -1)), ((W - r, r), (1, -1)), ((W - r, H - r), (1, 1)),
                               ((r, H - r), (-1, 1))):
        add_arc(board, (cx + sx * r, cy), (cx + sx * (r - d), cy + sy * (r - d)), (cx, cy + sy * r))
    for slot in VENT_SLOTS:
        add_rect(board, *slot)


def add_rect(board, x0, y0, x1, y1):
    s = pcbnew.PCB_SHAPE(board)
    s.SetShape(pcbnew.SHAPE_T_RECT)
    s.SetStart(mm(x0, y0))
    s.SetEnd(mm(x1, y1))
    s.SetLayer(pcbnew.Edge_Cuts)
    s.SetWidth(pcbnew.FromMM(0.05))
    board.Add(s)


def add_text(board, text, x, y, size=1.0):
    t = pcbnew.PCB_TEXT(board)
    t.SetText(text)
    t.SetPosition(mm(x, y))
    t.SetLayer(pcbnew.F_SilkS)
    t.SetTextSize(pcbnew.VECTOR2I(pcbnew.FromMM(size), pcbnew.FromMM(size)))
    t.SetTextThickness(pcbnew.FromMM(0.15))
    board.Add(t)


VENT_KEEPOUT = "SoC vent: no parts, no copper"


def add_keepout(board):
    x0, y0, x1, y1 = SOC_KEEPOUT
    z = pcbnew.ZONE(board)
    z.SetIsRuleArea(True)
    z.SetDoNotAllowFootprints(True)
    z.SetDoNotAllowTracks(True)
    z.SetDoNotAllowVias(True)
    z.SetDoNotAllowPads(True)
    z.SetDoNotAllowZoneFills(True)
    z.SetLayerSet(pcbnew.LSET.AllCuMask())
    z.SetZoneName(VENT_KEEPOUT)
    outline = z.Outline()
    outline.NewOutline()
    for x, y in ((x0, y0), (x1, y0), (x1, y1), (x0, y1)):
        outline.Append(mm(x, y))
    board.Add(z)


def main():
    if BOARD.exists() and "--force" not in sys.argv:
        sys.exit(f"{BOARD.name} exists and may hold placement or routing; pass --force to replace it")
    if not NETLIST.exists():
        sys.exit(f"{NETLIST} missing; run ./check.sh first")
    libs = footprint_dirs()
    parts, pins = read_netlist()
    board = pcbnew.BOARD()
    board.GetDesignSettings().SetBoardThickness(pcbnew.FromMM(1.6))
    board.SetCopperLayerCount(2)
    # fab.sh plots Gerbers, drill and placement from here: the board's bottom-left corner
    board.GetDesignSettings().SetAuxOrigin(mm(0, H))

    nets = {}
    for name in sorted(set(pins.values())):
        if name.startswith("unconnected-"):
            continue
        n = pcbnew.NETINFO_ITEM(board, name)
        board.Add(n)
        nets[name] = n

    jacks = {}
    staged = []
    for part in parts:
        fp = new_footprint(libs, part)
        board.Add(fp)
        for pad in fp.Pads():
            net = pins.get((part["ref"], pad.GetNumber()))
            if net in nets:
                pad.SetNet(nets[net])
        if part["ref"] == "J1":
            place_header(fp)
        elif part["value"] in PORTS:
            jacks[part["value"]] = fp
        elif part["ref"] == "SW1":
            # side-push: the plunger faces the left-hand edge, its tip SW_RECESS back from it
            fp.SetOrientationDegrees(90)
            fp.SetPosition(mm(SW_RECESS + SW_PLUNGER_TIP, SW_Y + SW_CENTRE))
        elif part["ref"] == "D6":
            fp.SetOrientationDegrees(90)
            fp.SetPosition(mm(2.5, 28.0))
        else:
            staged.append(fp)

    # The five jacks, barrel out over the far long edge, body face on the edge.
    xs = [W / 2 + (i - 2) * JACK_PITCH for i in range(5)]
    for x, label in zip(xs, PORTS):
        fp = jacks[label]
        fp.SetOrientationDegrees(180)
        fp.SetPosition(mm(x + JACK_BARREL_X, H - JACK_FACE))
        fp.Reference().SetPosition(mm(x, H - 4.0))  # on the jack's body, inside the board
        add_text(board, label, x, H - 16.0)  # above the jack's courtyard
    add_text(board, "BTN", 4.5, 13.5, 0.8)
    add_text(board, "LED", 2.5, 31.0, 0.8)

    add_outline(board)
    add_keepout(board)

    for i, (x, y) in enumerate(HOLES):
        fp = load(libs, "MountingHole:MountingHole_2.7mm_M2.5")
        fp.SetReference(f"H{i + 1}")
        fp.SetValue("M2.5")
        fp.SetBoardOnly(True)
        fp.SetExcludedFromBOM(True)
        fp.SetExcludedFromPosFiles(True)
        fp.SetPosition(mm(x, y))
        board.Add(fp)

    stage(staged)
    board.BuildConnectivity()
    pcbnew.SaveBoard(str(BOARD), board)
    write_project()
    print(f"wrote {BOARD.relative_to(HERE)}")


def stage(fps):
    """Lays the unplaced parts out to the right of the board, in reference order, 1 mm apart."""
    def key(fp):
        ref = fp.GetReference()
        prefix = ref.rstrip("0123456789")
        return prefix, int(ref[len(prefix):] or 0)

    x0, x, y, row = W + 10.0, W + 10.0, 0.0, 0.0
    prefix = None
    for fp in sorted(fps, key=key):
        p = key(fp)[0]
        bb = fp.GetCourtyard(pcbnew.F_Cu).BBox()
        if bb.GetWidth() == 0:
            bb = fp.GetBoundingBox(False)
        w, h = pcbnew.ToMM(bb.GetWidth()), pcbnew.ToMM(bb.GetHeight())
        if (prefix is not None and p != prefix) or x + w > x0 + 45:
            x, y, row = x0, y + row + 1.0, 0.0
        prefix = p
        fp.SetPosition(mm(0, 0))
        bb = fp.GetCourtyard(pcbnew.F_Cu).BBox() if fp.GetCourtyard(pcbnew.F_Cu).BBox().GetWidth() \
            else fp.GetBoundingBox(False)
        fp.SetPosition(mm(x - (pcbnew.ToMM(bb.GetX()) - OX), y - (pcbnew.ToMM(bb.GetY()) - OY)))
        x += w + 1.0
        row = max(row, h)


def write_project():
    pro = json.loads(PROJECT.read_text()) if PROJECT.exists() else {}
    ds = pro.setdefault("board", {}).setdefault("design_settings", {})
    ds.setdefault("rules", {}).update(RULES)
    ns = pro.setdefault("net_settings", {})
    ns["classes"] = [{**NETCLASS_BASE, **c} for c in NETCLASSES]
    ns["netclass_patterns"] = [{"netclass": c, "pattern": p} for c, p in PATTERNS]
    ns.setdefault("meta", {"version": 4})
    PROJECT.write_text(json.dumps(pro, indent=2, sort_keys=True) + "\n")


if __name__ == "__main__":
    main()
