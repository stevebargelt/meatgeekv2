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
        k = keepouts[0]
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
