"""Checks the board file's mechanics and parts against the spec (issues #383, #387).

It reads kicad/meatgeek-hat.kicad_pcb and the netlist ./check.sh exports (HAT_NETLIST overrides it),
so it still holds once a person has placed and routed the board: it asserts the outline, the holes,
the header, the jacks, the vent and that every schematic part is on the board with its nets.
Coordinates are board coordinates: millimetres from the outline's top-left corner, y down.
"""

from __future__ import annotations

import fnmatch
import json
import math
import os
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))

from hat.sexpr import child, children, parse, value  # noqa: E402

BOARD = HERE / "kicad" / "meatgeek-hat.kicad_pcb"
PROJECT = HERE / "kicad" / "meatgeek-hat.kicad_pro"
NETLIST = Path(os.environ.get("HAT_NETLIST", HERE / "build" / "meatgeek-hat.net"))

W, H = 65.0, 56.5
PI_HOLES = {(3.5, 3.5), (61.5, 3.5), (3.5, 52.5), (61.5, 52.5)}
# Pi 4 header: pin 1 on the inner row, pin 2 on the row by the board edge, 2.54mm pitch, centred
# between the holes (x = 32.5) and 3.5mm from the edge the holes share.
PIN1 = (32.5 - 9.5 * 2.54, 3.5 + 1.27)
PIN2 = (32.5 - 9.5 * 2.54, 3.5 - 1.27)
PORTS = ["SMOKER", "FOOD 1", "FOOD 2", "FOOD 3", "FOOD 4"]
TOL = 0.01


def _floats(node, name):
    c = child(node, name)
    return [float(v) for v in c[1:] if _is_num(v)] if c else []


def _is_num(v):
    try:
        float(v)
        return True
    except (TypeError, ValueError):
        return False


class Board:
    def __init__(self, path: Path):
        self.tree = parse(path.read_text())
        edges = [g for g in children(self.tree, "gr_rect") + children(self.tree, "gr_line")
                 + children(self.tree, "gr_arc") if value(g, "layer") == "Edge.Cuts"]
        xs, ys = [], []
        for g in edges:
            for key in ("start", "end", "mid"):
                p = _floats(g, key)
                if p:
                    xs.append(p[0])
                    ys.append(p[1])
        self.edges = edges
        self.ox, self.oy = min(xs), min(ys)
        self.size = (max(xs) - self.ox, max(ys) - self.oy)
        self.footprints = {}
        for fp in children(self.tree, "footprint"):
            props = {p[1]: p[2] for p in children(fp, "property")}
            self.footprints[props["Reference"]] = fp

    def at(self, fp):
        x, y, *rot = _floats(fp, "at")
        return x - self.ox, y - self.oy, (rot[0] if rot else 0.0)

    def pads(self, fp):
        """pad number -> (board x, board y, net name or None)."""
        fx, fy, rot = self.at(fp)
        a = math.radians(rot)
        out = {}
        for pad in children(fp, "pad"):
            px, py = _floats(pad, "at")[:2]
            # KiCad rotates footprints counter-clockwise on screen, with y pointing down.
            x = fx + px * math.cos(a) + py * math.sin(a)
            y = fy - px * math.sin(a) + py * math.cos(a)
            net = child(pad, "net")
            name = net[-1] if net else None
            out.setdefault(pad[1], (x, y, name))
        return out

    def texts(self, layer):
        out = []
        for t in children(self.tree, "gr_text"):
            if value(t, "layer") == layer:
                x, y = _floats(t, "at")[:2]
                out.append((t[1], x - self.ox, y - self.oy))
        return out


class BoardTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.board = Board(BOARD)

    def test_outline_is_the_hat_size(self):
        self.assertAlmostEqual(self.board.size[0], W, delta=TOL)
        self.assertAlmostEqual(self.board.size[1], H, delta=TOL)

    def test_four_m25_holes_on_the_pi4_pattern(self):
        holes = set()
        for ref, fp in self.board.footprints.items():
            if fp[1].startswith("MountingHole:") and "M2.5" in fp[1]:
                x, y, _ = self.board.at(fp)
                holes.add((round(x, 2), round(y, 2)))
        self.assertEqual(holes, PI_HOLES)

    def test_pi_header_mates_with_the_pi_from_below(self):
        j1 = self.board.footprints["J1"]
        self.assertEqual(value(j1, "layer"), "B.Cu", "the socket sits under the HAT, on the Pi")
        pads = self.board.pads(j1)
        self.assertEqual(len(pads), 40)
        for pin, want in (("1", PIN1), ("2", PIN2)):
            self.assertAlmostEqual(pads[pin][0], want[0], delta=TOL, msg=f"J1 pin {pin} x")
            self.assertAlmostEqual(pads[pin][1], want[1], delta=TOL, msg=f"J1 pin {pin} y")
        # odd pins run along the inner row, left to right
        self.assertAlmostEqual(pads["39"][0], PIN1[0] + 19 * 2.54, delta=TOL)
        self.assertAlmostEqual(pads["39"][1], PIN1[1], delta=TOL)

    def jacks(self):
        jacks = [fp for fp in self.board.footprints.values() if "Jack_3.5mm" in fp[1]]
        by_value = {}
        for fp in jacks:
            props = {p[1]: p[2] for p in children(fp, "property")}
            by_value[props["Value"]] = fp
        return by_value

    def test_five_jacks_on_the_far_long_edge_in_order_at_least_9mm_apart(self):
        jacks = self.jacks()
        self.assertEqual(sorted(jacks), sorted(PORTS))
        xs = []
        for label in PORTS:
            pads = self.board.pads(jacks[label]).values()
            self.assertGreater(max(p[1] for p in pads), H - 15, f"{label} is by the far long edge")
            xs.append(sum(p[0] for p in pads) / len(pads))
        self.assertEqual(xs, sorted(xs), "SMOKER, FOOD 1 .. FOOD 4 from left to right")
        for a, b in zip(xs, xs[1:]):
            self.assertGreaterEqual(b - a, 9.0)

    def courtyard(self, fp):
        """The board-coordinate box around a footprint's courtyard lines and rectangles."""
        return self.extent(fp, "CrtYd")

    def extent(self, fp, layer):
        """The board-coordinate box around a footprint's shapes on F.<layer> or B.<layer>."""
        fx, fy, rot = self.board.at(fp)
        a = math.radians(rot)
        xs, ys = [], []
        shapes = children(fp, "fp_line") + children(fp, "fp_rect") + children(fp, "fp_poly") \
            + children(fp, "fp_circle")
        for g in shapes:
            if not (value(g, "layer") or "").endswith(layer):
                continue
            if g[0] == "fp_circle":
                (cx, cy), (ex, ey) = _floats(g, "center"), _floats(g, "end")
                r = math.hypot(ex - cx, ey - cy)
                pts = [(cx - r, cy - r), (cx + r, cy + r), (cx - r, cy + r), (cx + r, cy - r)]
            else:
                pts = [p for k in ("start", "end") if (p := _floats(g, k))]
            pts += [(float(p[1]), float(p[2])) for p in children(child(g, "pts") or [], "xy")]
            for px, py in pts:
                xs.append(fx + px * math.cos(a) + py * math.sin(a))
                ys.append(fy - px * math.sin(a) + py * math.cos(a))
        return min(xs), min(ys), max(xs), max(ys)

    def test_jacks_clear_the_corner_mounting_holes(self):
        holes = [fp for fp in self.board.footprints.values() if fp[1].startswith("MountingHole:")]
        for label, jack in self.jacks().items():
            jx0, jy0, jx1, jy1 = self.courtyard(jack)
            for hole in holes:
                hx0, hy0, hx1, hy1 = self.courtyard(hole)
                with self.subTest(jack=label, hole=self.board.at(hole)[:2]):
                    self.assertTrue(jx1 <= hx0 or hx1 <= jx0 or jy1 <= hy0 or hy1 <= jy0,
                                    "courtyards overlap")

    def test_button_and_led_sit_on_the_microsd_edge_with_the_plunger_recessed(self):
        # #387: the right-hand edge faces the Pi 4's USB and Ethernet ports, so SW1 and D6 sit on
        # the left (microSD) short edge. SW1's plunger (drawn on its Fab layer) faces that edge
        # and stops just inside it, so the case can recess it.
        for ref in ("SW1", "D6"):
            with self.subTest(ref=ref):
                _, _, x1, _ = self.extent(self.board.footprints[ref], "Fab")
                self.assertLess(x1, 10.0, f"{ref} is by the left-hand edge")
        tip = self.extent(self.board.footprints["SW1"], "Fab")[0]
        self.assertGreaterEqual(tip, 0.0, "the plunger stays inside the outline")
        self.assertLessEqual(tip, 1.5, "the plunger reaches the edge")

    def test_only_references_print_on_the_silkscreen(self):
        for ref, fp in self.board.footprints.items():
            for prop in children(fp, "property"):
                if prop[1] == "Reference" or not (value(prop, "layer") or "").endswith("SilkS"):
                    continue
                with self.subTest(ref=ref, field=prop[1]):
                    self.assertEqual(value(prop, "hide"), "yes", "a part's data field on the silkscreen")

    def test_hand_soldered_jacks_and_button_are_through_hole_and_out_of_the_cpl_and_bom(self):
        hand = list(self.jacks().values()) + [self.board.footprints["SW1"]]
        for fp in hand:
            props = {p[1]: p[2] for p in children(fp, "property")}
            with self.subTest(ref=props["Reference"]):
                attr = child(fp, "attr")
                self.assertIn("through_hole", attr, "fab.sh's --smd-only placement leaves it out")
                self.assertIn("exclude_from_pos_files", attr)
                self.assertIn("exclude_from_bom", attr)
                self.assertNotIn("LCSC", props)

    def test_each_jack_is_labelled_on_the_silkscreen(self):
        texts = self.board.texts("F.SilkS")
        for label, fp in self.jacks().items():
            jx = sum(p[0] for p in self.board.pads(fp).values()) / len(self.board.pads(fp))
            near = [t for t in texts if t[0] == label and abs(t[1] - jx) < 4.5]
            self.assertTrue(near, f"no silkscreen {label!r} by its jack")

    def test_a_keepout_with_a_vent_sits_over_the_soc(self):
        keepouts = [z for z in children(self.board.tree, "zone") if child(z, "keepout")]
        self.assertTrue(keepouts, "no rule area")
        k = next(z for z in keepouts if (value(z, "name") or "").startswith("SoC vent"))
        rules = {r[0]: r[1] for r in child(k, "keepout")[1:]}
        self.assertEqual(rules.get("footprints"), "not_allowed")
        self.assertEqual(rules.get("tracks"), "not_allowed")
        pts = [(float(p[1]) - self.board.ox, float(p[2]) - self.board.oy)
               for p in children(child(child(k, "polygon"), "pts"), "xy")]
        x0, x1 = min(p[0] for p in pts), max(p[0] for p in pts)
        y0, y1 = min(p[1] for p in pts), max(p[1] for p in pts)
        # every cut-out inside the outline is a vent slot, and each sits inside the keep-out
        slots = [g for g in self.board.edges if g[0] == "gr_rect"
                 and (_floats(g, "end")[0] - _floats(g, "start")[0]) < W - TOL]
        self.assertGreaterEqual(len(slots), 2, "no vent slots")
        for g in slots:
            (sx, sy), (ex, ey) = _floats(g, "start"), _floats(g, "end")
            for x, y in ((sx, sy), (ex, ey)):
                self.assertTrue(x0 <= x - self.board.ox <= x1 and y0 <= y - self.board.oy <= y1)
        # #457: centred on the SoC's lid, the slots spread across most of it
        self.assertAlmostEqual((x0 + x1) / 2, (SOC_LID[0] + SOC_LID[2]) / 2, delta=TOL)
        self.assertAlmostEqual((y0 + y1) / 2, (SOC_LID[1] + SOC_LID[3]) / 2, delta=TOL)
        self.assertTrue(x0 <= SOC_LID[0] and SOC_LID[2] <= x1 and y0 <= SOC_LID[1] and SOC_LID[3] <= y1,
                        "the keep-out covers the lid")
        sx0 = min(_floats(g, "start")[0] for g in slots) - self.board.ox
        sx1 = max(_floats(g, "end")[0] for g in slots) - self.board.ox
        sy0 = min(_floats(g, "start")[1] for g in slots) - self.board.oy
        sy1 = max(_floats(g, "end")[1] for g in slots) - self.board.oy
        self.assertAlmostEqual((sx0 + sx1) / 2, 29.25, delta=TOL)
        self.assertAlmostEqual((sy0 + sy1) / 2, 23.5, delta=TOL)
        self.assertGreaterEqual(sx1 - sx0, 0.8 * (SOC_LID[2] - SOC_LID[0]), "the slots span most of the lid")
        self.assertGreaterEqual(sy1 - sy0, 0.8 * (SOC_LID[3] - SOC_LID[1]), "the slots span most of the lid")

    def test_corners_are_rounded_to_3mm(self):
        # the Raspberry Pi HAT mechanical drawing (#457)
        arcs = [g for g in self.board.edges if g[0] == "gr_arc"]
        self.assertEqual(len(arcs), 4, "one arc per corner")
        for g in arcs:
            (sx, sy), (mx, my), (ex, ey) = _floats(g, "start"), _floats(g, "mid"), _floats(g, "end")
            # the arc's centre: 3 mm in from both edges at its corner
            cx = self.board.ox + (3.0 if min(sx, ex) - self.board.ox < W / 2 else W - 3.0)
            cy = self.board.oy + (3.0 if min(sy, ey) - self.board.oy < H / 2 else H - 3.0)
            for x, y in ((sx, sy), (mx, my), (ex, ey)):
                self.assertAlmostEqual(math.hypot(x - cx, y - cy), 3.0, delta=TOL)

    def test_two_layer_board_1_6mm(self):
        layers = [c for c in child(self.board.tree, "layers")[1:] if c[2] == "signal"]
        self.assertEqual([c[1] for c in layers], ["F.Cu", "B.Cu"])
        self.assertEqual(float(value(child(self.board.tree, "general"), "thickness")), 1.6)

    def test_project_has_jlcpcb_rules_and_power_and_analog_classes(self):
        pro = json.loads(PROJECT.read_text())
        rules = pro["board"]["design_settings"]["rules"]
        self.assertGreaterEqual(rules["min_clearance"], 0.127)
        self.assertGreaterEqual(rules["min_track_width"], 0.127)
        self.assertGreaterEqual(rules["min_via_diameter"], 0.45)
        self.assertGreaterEqual(rules["min_through_hole_diameter"], 0.3)
        classes = {c["name"] for c in pro["net_settings"]["classes"]}
        self.assertTrue({"Default", "Power", "Analog"} <= classes)
        patterns = {(p["netclass"], p["pattern"]) for p in pro["net_settings"]["netclass_patterns"]}
        for net in ("GND", "+3V3", "+5V"):
            self.assertIn(("Power", net), patterns)
        for net in ("+3V3A", "SMOKER_NODE", "SMOKER_ADC", "FOOD4_ADC"):
            self.assertTrue(any(c == "Analog" and _glob(p, net) for c, p in patterns), net)


def _glob(pattern, name):
    return fnmatch.fnmatchcase(name, pattern)


# The Port table in the README: jack, divider, series, filter cap, TVS.
PORT_PARTS = {
    "J2": ("R1", "R2", "C5", "D1"),
    "J3": ("R3", "R4", "C6", "D2"),
    "J4": ("R5", "R6", "C7", "D3"),
    "J5": ("R7", "R8", "C8", "D4"),
    "J6": ("R9", "R10", "C9", "D5"),
}
HOLE_RADIUS = 2.7 / 2
STANDOFF_CLEARANCE = 3.0  # copper and parts kept this far from each M2.5 hole's edge (#388)
# The Pi 4's SoC lid (Pi 4 mechanical drawing and DXF) and the vent's keep-out round it (#457)
SOC_LID = (21.75, 16.0, 36.75, 31.0)
SOC_KEEPOUT = (20.25, 14.5, 38.25, 32.5)
# The Pi 4's PoE header J14, under the HAT (Pi 4 DXF, PARTS_TOP)
POE_HEADER = (59.0, 7.14, 64.0, 12.14)
# Fixed by #387, not by placement: the header mates with the Pi, the jacks sit on the edge.
MECHANICAL = {"J1", "J2", "J3", "J4", "J5", "J6"}


def _overlap(a, b):
    return not (a[2] <= b[0] or b[2] <= a[0] or a[3] <= b[1] or b[3] <= a[1])


def _gap(a, b):
    """The distance between two boxes, 0 when they touch or overlap."""
    dx = max(b[0] - a[2], a[0] - b[2], 0.0)
    dy = max(b[1] - a[3], a[1] - b[3], 0.0)
    return math.hypot(dx, dy)


def _box_to_point(box, x, y):
    dx = max(box[0] - x, 0.0, x - box[2])
    dy = max(box[1] - y, 0.0, y - box[3])
    return math.hypot(dx, dy)


class PlacementTest(unittest.TestCase):
    """The placement rules of #388: every part is on the board where the spec puts it."""

    @classmethod
    def setUpClass(cls):
        cls.board = Board(BOARD)
        cls.boxes = BoardTest()
        cls.boxes.board = cls.board
        cls.fps = {ref: fp for ref, fp in cls.board.footprints.items() if not ref.startswith("H")}

    def box(self, ref):
        return self.boxes.courtyard(self.board.footprints[ref])

    def test_every_surface_mount_part_is_on_the_top_side(self):
        for ref, fp in self.fps.items():
            pads = children(fp, "pad")
            if pads and all(p[2] == "smd" for p in pads):
                with self.subTest(ref=ref):
                    self.assertEqual(value(fp, "layer"), "F.Cu", "JLCPCB assembles the top only")

    def test_every_part_sits_inside_the_outline(self):
        for ref in self.fps.keys() - MECHANICAL:
            x0, y0, x1, y1 = self.box(ref)
            with self.subTest(ref=ref):
                self.assertTrue(-0.3 <= x0 and x1 <= W + 0.3 and -0.3 <= y0 and y1 <= H + 0.3,
                                f"courtyard {x0:.1f},{y0:.1f} .. {x1:.1f},{y1:.1f}")

    def test_no_part_sits_in_the_vent(self):
        for ref in self.fps:
            with self.subTest(ref=ref):
                self.assertFalse(_overlap(self.box(ref), SOC_KEEPOUT))

    def test_no_two_parts_overlap(self):
        refs = sorted(self.fps.keys() - {"J1"})  # J1's courtyard is on the underside
        for i, a in enumerate(refs):
            for b in refs[i + 1:]:
                with self.subTest(a=a, b=b):
                    self.assertFalse(_overlap(self.box(a), self.box(b)))

    def test_parts_tracks_and_vias_keep_3mm_from_each_mounting_hole(self):
        keep = HOLE_RADIUS + STANDOFF_CLEARANCE
        for hx, hy in PI_HOLES:
            for ref in self.fps.keys() - MECHANICAL:
                with self.subTest(hole=(hx, hy), ref=ref):
                    self.assertGreaterEqual(_box_to_point(self.box(ref), hx, hy), keep)
            # J1's end pins, fixed by the Pi, sit 5 mm from H1 and H2: a track may leave them
            j1 = self.board.pads(self.board.footprints["J1"])
            ends = [j1[p][:2] for p in ("1", "2", "39", "40")]
            for seg in children(self.board.tree, "segment"):
                (sx, sy), (ex, ey) = _floats(seg, "start"), _floats(seg, "end")
                sx, sy, ex, ey = sx - self.board.ox, sy - self.board.oy, ex - self.board.ox, ey - self.board.oy
                if any(math.hypot(px - qx, py - qy) < 0.9 for px, py in ends for qx, qy in ((sx, sy), (ex, ey))):
                    continue
                half = float(value(seg, "width")) / 2
                d = _segment_to_point(sx, sy, ex, ey, hx, hy)
                self.assertGreaterEqual(d - half, keep, f"a track near the hole at {hx}, {hy}")
            for via in children(self.board.tree, "via"):
                vx, vy = _floats(via, "at")[:2]
                r = float(value(via, "size")) / 2
                d = math.hypot(vx - self.board.ox - hx, vy - self.board.oy - hy)
                self.assertGreaterEqual(d - r, keep, f"a via near the hole at {hx}, {hy}")

    def test_each_ports_parts_sit_behind_its_own_jack_between_it_and_u1(self):
        u1_y = self.board.at(self.board.footprints["U1"])[1]
        jacks_top = min(self.box(j)[1] for j in PORT_PARTS)
        for jack, parts in PORT_PARTS.items():
            tip_x = self.board.pads(self.board.footprints[jack])["T"][0]
            # FOOD 1 and FOOD 2 sit behind the vent, so their parts go just beside it
            for ref in parts:
                x, y, _ = self.board.at(self.board.footprints[ref])
                with self.subTest(jack=jack, ref=ref):
                    self.assertTrue(u1_y < y < jacks_top, f"{ref} at y {y:.1f}")
                    self.assertLess(abs(x - tip_x), 8.0, f"{ref} is {abs(x - tip_x):.1f} mm from its jack")

    def test_u1_is_clear_of_the_vent_with_its_supply_parts_beside_it(self):
        u1 = self.box("U1")
        for ref in ("C1", "C2", "C3", "C4", "FB1"):
            with self.subTest(ref=ref):
                self.assertLessEqual(_gap(u1, self.box(ref)), 3.0)

    def test_r13_sits_next_to_the_status_led(self):
        self.assertLessEqual(_gap(self.box("R13"), self.box("D6")), 3.0)

    def test_display_and_spare_headers_sit_by_a_board_edge(self):
        for ref in ("J7", "J8", "J9", "JP1"):
            x0, y0, x1, y1 = self.box(ref)
            with self.subTest(ref=ref):
                self.assertLessEqual(min(x0, y0, W - x1, H - y1), 3.0)

    def test_display_parts_sit_away_from_the_port_parts(self):
        ports = [r for parts in PORT_PARTS.values() for r in parts]
        for ref in ("Q1", "Q2", "R11", "R12", "J8", "JP1"):
            for port in ports:
                with self.subTest(ref=ref, port=port):
                    self.assertGreaterEqual(_gap(self.box(ref), self.box(port)), 5.0)

    def test_the_eeprom_parts_sit_near_id_sd_and_id_sc(self):
        pads = self.board.pads(self.board.footprints["J1"])
        x = (pads["27"][0] + pads["28"][0]) / 2
        y = (pads["27"][1] + pads["28"][1]) / 2
        for ref in ("U2", "R14", "R15", "R16", "C10"):
            with self.subTest(ref=ref):
                self.assertLessEqual(_box_to_point(self.box(ref), x, y), 15.0)

    def test_jp1_sits_on_the_left_edge_with_its_5v_pin_by_j1s_5v_pins(self):
        jp1 = self.board.pads(self.board.footprints["JP1"])
        j1 = self.board.pads(self.board.footprints["J1"])
        self.assertLessEqual(self.box("JP1")[0], 3.0, "on the left edge")
        d = min(math.hypot(jp1["1"][0] - j1[p][0], jp1["1"][1] - j1[p][1]) for p in ("2", "4"))
        self.assertLessEqual(d, 8.0, "+5V runs a short way from J1 pin 2 or 4 to JP1 pin 1")

    def test_j9_keeps_1mm_from_the_pis_poe_header(self):
        # J9's body: its outline on F.Fab, the plastic that stands beside J14 (#457)
        poe = (POE_HEADER[0] - 1, POE_HEADER[1] - 1, POE_HEADER[2] + 1, POE_HEADER[3] + 1)
        body = self.boxes.extent(self.board.footprints["J9"], "Fab")
        self.assertFalse(_overlap(body, poe), f"J9's body {body}")
        for pin, (x, y, _) in self.board.pads(self.board.footprints["J9"]).items():
            with self.subTest(pin=pin):
                self.assertFalse(_overlap((x - 0.85, y - 0.85, x + 0.85, y + 0.85), poe))
        self.assertFalse(_overlap(self.box("J9"), self.box("J7")), "J7 stays clear")

    def test_no_track_runs_under_u1(self):
        # MCP3008 datasheet 6.4; #457: on F.Cu no track between U1's pad rows (the pads' inner ends
        # sit 1.5 mm either side of its centre line), on B.Cu none in its courtyard; no via in it
        box = self.box("U1")
        cy = (box[1] + box[3]) / 2
        under = {"F.Cu": (box[0], cy - 1.2, box[2], cy + 1.2), "B.Cu": box}
        for seg in children(self.board.tree, "segment"):
            (ax, ay), (bx, by) = _floats(seg, "start"), _floats(seg, "end")
            ax, ay, bx, by = ax - self.board.ox, ay - self.board.oy, bx - self.board.ox, by - self.board.oy
            net, layer = value(seg, "net"), value(seg, "layer")
            with self.subTest(net=net, layer=layer, start=(round(ax, 2), round(ay, 2))):
                self.assertFalse(_segment_crosses_box(ax, ay, bx, by, under[layer]), "a track under U1")
        for via in children(self.board.tree, "via"):
            x, y = _floats(via, "at")[:2]
            x, y = x - self.board.ox, y - self.board.oy
            self.assertFalse(_overlap((x, y, x, y), box), f"a via under U1 at {x:.2f}, {y:.2f}")

    def test_spi_clock_keeps_away_from_the_analog_nets(self):
        segs = [(value(s, "net"), *_floats(s, "start"), *_floats(s, "end"), float(value(s, "width")),
                 value(s, "layer")) for s in children(self.board.tree, "segment")]
        clock = [s for s in segs if s[0] == "SPI0_SCLK"]
        analog = [s for s in segs if s[0].endswith(("_ADC", "_NODE"))]
        self.assertTrue(clock, "SPI0_SCLK is not routed")
        for c in clock:
            for a in (a for a in analog if a[6] == c[6]):
                gap = _segment_gap(c[1:5], a[1:5]) - c[5] / 2 - a[5] / 2
                self.assertGreaterEqual(gap, 0.3 - TOL, f"SPI0_SCLK {gap:.2f} mm from {a[0]}")

    def test_5v_runs_at_the_power_class_width(self):
        # #457: 0.5 mm, but 0.4 mm where it must pass between J1's pins 1 and 3
        narrow = 0.0
        for seg in children(self.board.tree, "segment"):
            if value(seg, "net") != "+5V":
                continue
            (ax, ay), (bx, by) = _floats(seg, "start"), _floats(seg, "end")
            width, length = float(value(seg, "width")), math.hypot(bx - ax, by - ay)
            with self.subTest(start=(ax, ay), end=(bx, by)):
                if width < 0.5 - TOL:
                    self.assertGreaterEqual(width, 0.4 - TOL)
                    narrow += length
        self.assertLessEqual(narrow, 3.0, "+5V narrower than 0.5 mm only between J1's rows")

    def test_gnd_pours_relieve_the_through_hole_pads(self):
        # #457: a normal iron solders the jacks, SW1, J7, J8 and JP1 to GND. J1's and J9's GND pins
        # join solid (route.py's SOLID_GND): between their pins the pour breaks into islands. Only
        # theirs: every other through-hole GND pad takes the pours' relief.
        solid, j1_j9_gnd = set(), set()
        for ref, fp in self.board.footprints.items():
            for pad in children(fp, "pad"):
                if value(pad, "net") != "GND" or pad[2] != "thru_hole":
                    continue
                if ref in ("J1", "J9"):
                    j1_j9_gnd.add((ref, pad[1]))
                if value(pad, "zone_connect") == "2":  # 2: solid
                    solid.add((ref, pad[1]))
        self.assertTrue(j1_j9_gnd, "no GND pads on J1 or J9")
        self.assertEqual(solid, j1_j9_gnd, "the through-hole GND pads that join solid")
        for z in children(self.board.tree, "zone"):
            if value(z, "net_name") == "GND" or value(z, "net") == "GND":
                with self.subTest(zone=value(z, "name")):
                    self.assertEqual(value(z, "connect_pads"), "thru_hole_only")

    def test_gnd_stitching_vias_join_the_pours_along_each_edge_and_across_the_board(self):
        vias = [(x - self.board.ox, y - self.board.oy) for v in children(self.board.tree, "via")
                if value(v, "net") == "GND"
                for x, y in [_floats(v, "at")[:2]]]
        # the jacks' pads fill the bottom edge, so its row may sit up to 4.5 mm in
        for name, near in (("top", lambda x, y: y < 2), ("bottom", lambda x, y: y > H - 4.5),
                           ("left", lambda x, y: x < 2), ("right", lambda x, y: x > W - 2)):
            with self.subTest(edge=name):
                self.assertGreaterEqual(sum(near(x, y) for x, y in vias), 3, f"GND vias along the {name} edge")
        inner = [(x, y) for x, y in vias if 2 <= x <= W - 2 and 2 <= y <= H - 2]
        self.assertGreaterEqual(len(inner), 10, "GND vias across the board")
        for x, y in vias:
            with self.subTest(via=(round(x, 1), round(y, 1))):
                self.assertFalse(_overlap((x, y, x, y), SOC_KEEPOUT), "a via in the vent")

    def test_routed_with_ground_poured_on_both_sides(self):
        self.assertTrue(children(self.board.tree, "segment"), "no tracks")
        layers = set()
        for z in children(self.board.tree, "zone"):
            if value(z, "net_name") == "GND" or value(z, "net") == "GND":
                layer = child(z, "layer") or child(z, "layers")
                layers.update(layer[1:])
                self.assertTrue(children(z, "filled_polygon"), "a GND zone is not filled")
        self.assertTrue({"F.Cu", "B.Cu"} <= layers, f"GND zones on {sorted(layers)}")


def _segment_crosses_box(ax, ay, bx, by, box, steps=50):
    return any(box[0] <= ax + (bx - ax) * i / steps <= box[2] and box[1] <= ay + (by - ay) * i / steps <= box[3]
               for i in range(steps + 1))


def _segment_gap(a, b):
    """The least distance between two segments (x0, y0, x1, y1) that do not cross."""
    return min(_segment_to_point(*a, *b[:2]), _segment_to_point(*a, *b[2:]),
               _segment_to_point(*b, *a[:2]), _segment_to_point(*b, *a[2:]))


def _segment_to_point(ax, ay, bx, by, px, py):
    dx, dy = bx - ax, by - ay
    t = 0.0 if dx == dy == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(ax + t * dx - px, ay + t * dy - py)


def _text_box(text, x, y, node):
    """A box at least as large as KiCad's stroke-font text: about one text height per character."""
    font = child(child(node, "effects") or [], "font") or []
    h, w = (_floats(font, "size") or [1.0, 1.0])[:2]
    width = len(text) * w + (_floats(font, "thickness") or [0.15])[0]
    justify = child(child(node, "effects") or [], "justify") or []
    x0 = x if "left" in justify else x - width if "right" in justify else x - width / 2
    angle = (_floats(node, "at")[2:] or [0.0])[0]
    if round(angle) % 180 == 90:  # turned on its side: reads up or down the board
        return (x - 0.6 * h, y - width / 2, x + 0.6 * h, y + width / 2)
    return (x0, y - 0.6 * h, x0 + width, y + 0.6 * h)


# Every header's pins named on the silkscreen (#388): JP1's ends by the supply they pick.
PIN_LEGENDS = {
    "J8": {"1": "GND", "2": "VCC", "3": "SDA", "4": "SCL"},
    "J9": {"1": "VCC", "2": "GND", "3": "DIN", "4": "CLK", "5": "CS", "6": "DC", "7": "RST", "8": "BUSY"},
    "J7": {"1": "CH5", "2": "CH6", "3": "CH7", "4": "3V3", "5": "GND"},
    "JP1": {"1": "5V", "3": "3V3"},
}


class SilkscreenTest(unittest.TestCase):
    """The labels a person needs to build and set up the HAT are readable and on the board (#388)."""

    @classmethod
    def setUpClass(cls):
        cls.board = Board(BOARD)
        cls.texts = []  # (text, box) of every board text and printed reference on F.SilkS
        for t in children(cls.board.tree, "gr_text"):
            if value(t, "layer") == "F.SilkS":
                x, y = _floats(t, "at")[:2]
                cls.texts.append((t[1], _text_box(t[1], x - cls.board.ox, y - cls.board.oy, t)))
        for ref, fp in cls.board.footprints.items():
            for prop in children(fp, "property"):
                if prop[1] != "Reference" or value(prop, "layer") != "F.SilkS" or value(prop, "hide") == "yes":
                    continue
                fx, fy, rot = cls.board.at(fp)
                a = math.radians(rot)
                px, py = _floats(prop, "at")[:2]
                x, y = fx + px * math.cos(a) + py * math.sin(a), fy - px * math.sin(a) + py * math.cos(a)
                cls.texts.append((ref, _text_box(ref, x, y, prop)))
        cls.pads = []  # boxes of every pad on the top side: SMD on F.Cu and every through-hole pad
        for fp in cls.board.footprints.values():
            for (num, (x, y, _)), pad in zip(cls.board.pads(fp).items(), children(fp, "pad")):
                if pad[2] == "smd" and value(fp, "layer") != "F.Cu":
                    continue
                r = max(_floats(pad, "size")[:2]) / 2
                cls.pads.append((x - r, y - r, x + r, y + r))

    def test_each_port_label_overlaps_no_other_text_or_pad(self):
        for label in PORTS:
            boxes = [b for t, b in self.texts if t == label]
            self.assertEqual(len(boxes), 1, label)
            with self.subTest(label=label):
                others = [(t, b) for t, b in self.texts if t != label]
                hits = [t for t, b in others if _overlap(boxes[0], b)]
                self.assertEqual(hits, [], f"{label} overlaps these texts")
                self.assertFalse(any(_overlap(boxes[0], p) for p in self.pads), f"{label} overlaps a pad")

    def test_every_header_pin_is_named_beside_it(self):
        for ref, names in PIN_LEGENDS.items():
            pads = self.board.pads(self.board.footprints[ref])
            for pin, name in names.items():
                x, y, _ = pads[pin]
                with self.subTest(ref=ref, pin=pin):
                    near = [b for t, b in self.texts if t == name and _box_to_point(b, x, y) < 3.0]
                    self.assertTrue(near, f"no {name!r} beside {ref} pin {pin}")
                    # nearer its own pin than any other pin of the header
                    d = _box_to_point(near[0], x, y)
                    for other, (ox, oy, _) in pads.items():
                        if other != pin:
                            self.assertLess(d, _box_to_point(near[0], ox, oy))

    def test_every_silkscreen_text_sits_on_the_board(self):
        for text, (x0, y0, x1, y1) in self.texts:
            if text.startswith("H"):  # the mounting holes' references, inside their holes' rings
                continue
            with self.subTest(text=text):
                self.assertTrue(0 <= x0 and x1 <= W and 0 <= y0 and y1 <= H,
                                f"{x0:.1f},{y0:.1f} .. {x1:.1f},{y1:.1f}")


@unittest.skipUnless(NETLIST.exists(), f"{NETLIST} not exported; run ./check.sh")
class BoardMatchesSchematicTest(unittest.TestCase):
    def test_every_schematic_part_is_on_the_board_with_its_footprint_and_nets(self):
        board = Board(BOARD)
        tree = parse(NETLIST.read_text())
        pins = {}
        for net in children(child(tree, "nets"), "net"):
            for node in children(net, "node"):
                pins[(value(node, "ref"), value(node, "pin"))] = value(net, "name").lstrip("/")
        for comp in children(child(tree, "components"), "comp"):
            ref = value(comp, "ref")
            self.assertIn(ref, board.footprints, f"{ref} is not on the board")
            fp = board.footprints[ref]
            self.assertEqual(fp[1], value(comp, "footprint"), ref)
            for pin, (_, _, net) in board.pads(fp).items():
                if not pin:
                    continue
                want = pins.get((ref, pin))
                if want and not want.startswith("unconnected-"):
                    self.assertEqual(net, want, f"{ref} pin {pin}")


if __name__ == "__main__":
    unittest.main()
