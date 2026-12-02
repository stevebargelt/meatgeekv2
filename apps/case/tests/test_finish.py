"""The vents, the Port labels and the wordmark (#539), against the HAT's board file.

The base and the lid are built in their assembled positions, in the HAT board frame, and the tests
ask the solid model about them. The existing fit and collision tests (test_base.py, test_lid.py)
run on the same parts, vents and lettering included; the lid's own overhang test covers the
lettering; the bed fit and the watertight STL are in test_back_wall.py's PrintTest.
"""

from __future__ import annotations

import math
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import cadquery as cq  # noqa: E402

from case import design as d  # noqa: E402
from case import parts as p  # noqa: E402
from case.backwall import jack_hole_radius, layout  # noqa: E402
from case.base import base, column_radius, lid_screws, outline  # noqa: E402
from case.board import read_board  # noqa: E402
from case.build import TURN_ABOUT_X, TURN_ABOUT_Y  # noqa: E402
from case.buttonwall import button_cap, micro_sd_pocket_y, seat  # noqa: E402
from case.displays import PROFILES  # noqa: E402
from case.finish import (  # noqa: E402
    Label,
    base_vents,
    label_cutter,
    lid_vents,
    port_labels,
    wordmark_centre,
    wordmark_cutter,
)
from case.lid import display_holes, display_module, lid, lid_layout, plate  # noqa: E402

EPS = 0.02
VOL = 1e-6
FAR = 1000.0


def box(x0, y0, z0, x1, y1, z1) -> cq.Shape:
    return cq.Solid.makeBox(x1 - x0, y1 - y0, z1 - z0, cq.Vector(x0, y0, z0))


def z_cylinder(x, y, r, z0, z1) -> cq.Shape:
    return cq.Solid.makeCylinder(r, z1 - z0, cq.Vector(x, y, z0))


def between(a: cq.Vector, b: cq.Vector, r: float) -> cq.Shape:
    return cq.Solid.makeCylinder(r, (b - a).Length, a, b - a)


class FinishCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.board = read_board()
        cls.w = layout(cls.board)
        cls.seat = seat(cls.board)
        cls.lay = lid_layout(cls.board)
        cls.face = cls.lay.face
        cls.base = base(cls.board).val()
        cls.lid = lid(cls.board).val()
        cls.parts = {"base": cls.base, "lid": cls.lid}
        cls.vents = base_vents(cls.board) + lid_vents(cls.board)

    def assertClear(self, solid, probe, msg):
        self.assertLess(solid.intersect(probe).Volume(), VOL, msg)

    def assertSolid(self, solid, probe, msg):
        self.assertAlmostEqual(solid.intersect(probe).Volume(), probe.Volume(), delta=1e-3, msg=msg)

    def assertHits(self, solid, probe, msg):
        self.assertGreater(solid.intersect(probe).Volume(), VOL, msg)


class VentTest(FinishCase):
    def test_the_base_has_slots_low_on_its_left_and_right_walls(self):
        vents = base_vents(self.board)
        self.assertEqual({v.wall for v in vents}, {"left", "right"})
        # The counts the README gives: two in the left wall, in front of the button (toward -y), four in the right.
        self.assertEqual(sum(v.wall == "left" for v in vents), 2)
        self.assertEqual(sum(v.wall == "right" for v in vents), 4)
        for v in vents:
            if v.wall == "left":
                self.assertLess(v.along1, self.seat.axis_y - d.BUTTON_HOLE_DIAMETER / 2, "not in front of the button")
        zb, zs = self.w.floor_bottom_z, self.w.split_z
        for v in vents:
            with self.subTest(wall=v.wall, at=v.along0):
                self.assertLessEqual(v.z0 + d.VENT_SLOT_HEIGHT, zb + (zs - zb) / 3, "not low in the wall")
                self.assertGreaterEqual(v.z0, zb + d.FLOOR - EPS, "below the floor")
                outer = self.w.x0 if v.wall == "left" else self.w.x1
                self.assertAlmostEqual(v.outer, outer, delta=1e-9, msg="not in the wall's outer face")

    def test_the_lid_has_slots_high_on_its_back_wall(self):
        vents = lid_vents(self.board)
        self.assertEqual({v.wall for v in vents}, {"back"})
        self.assertEqual(len(vents), 8)  # the README's count
        zs, top = self.w.split_z, self.face.top_z
        for v in vents:
            with self.subTest(at=v.along0):
                self.assertGreaterEqual(v.z0, zs + 0.75 * (top - zs), "not high in the wall")
                self.assertAlmostEqual(v.outer, self.w.outer_y, delta=1e-9)
                # Under the inside of the top, which stays whole.
                self.assertLessEqual(v.inner_z0 + d.VENT_SLOT_HEIGHT, top - d.TOP - EPS)

    def test_each_slot_goes_through_its_wall_sloping_down_toward_the_outside(self):
        h = d.VENT_SLOT_HEIGHT
        for v in self.vents:
            part = self.parts[v.part]
            with self.subTest(part=v.part, wall=v.wall, at=v.along0):
                mid = (v.along0 + v.along1) / 2
                k = 0.5 * math.tan(math.radians(d.VENT_SLOPE_DEGREES))  # 0.5 mm past each face, down the slope
                outer = v.point(v.outer + v.out * 0.5, mid, v.z0 + h / 2 - k)
                inner = v.point(v.inner - v.out * 0.5, mid, v.inner_z0 + h / 2 + k)
                self.assertLess(outer.z, inner.z, "the slot doesn't slope down toward the outside")
                self.assertClear(part, between(outer, inner, 0.3), "the slot doesn't go through the wall")
                # Steep enough that no level line passes straight through: rain blown flat meets its floor.
                self.assertGreater(v.drop, h)
                for z in (v.z0 + 0.1, v.z0 + h - 0.1, v.inner_z0 + 0.1, v.inner_z0 + h - 0.1):
                    level = between(v.point(v.outer + v.out, mid, z), v.point(v.inner - v.out * 0.01, mid, z), 0.05)
                    self.assertHits(part, level, f"a level line passes through the slot at z {z:.2f}")

    def test_the_left_walls_slots_keep_clear_of_the_button_and_the_microsd_pocket(self):
        s, w = self.seat, self.w
        cap = button_cap(self.board).val()
        hole = cq.Solid.makeCylinder(d.BUTTON_HOLE_DIAMETER / 2, s.inner_x - s.outer_x + 2,
                                     cq.Vector(s.outer_x - 1, s.axis_y, s.axis_z), cq.Vector(1, 0, 0))
        y0, y1 = micro_sd_pocket_y()
        pocket = box(s.outer_x + d.WALL, y0, w.floor_top_z, s.inner_x + 1, y1, p.PI_UNDERSIDE_Z + d.CLEARANCE)
        screws = [z_cylinder(sc.x, sc.y, column_radius(), w.floor_bottom_z, w.split_z + d.LID_BOSS_HEIGHT)
                  for sc in lid_screws(w, s)]
        for v in self.vents:
            slot = v.solid(beyond=0.0)
            with self.subTest(part=v.part, wall=v.wall, at=v.along0):
                for name, other in [("button cap", cap), ("button hole", hole), ("microSD pocket", pocket)] + [
                        (f"lid screw {i}'s column", c) for i, c in enumerate(screws)]:
                    self.assertGreaterEqual(slot.distance(other), d.VENT_KEEP_OUT - EPS, f"too close to the {name}")
        self.assertGreater(sum(v.wall == "left" for v in self.vents), 0)

    def test_every_vents_overhang_is_at_most_45_degrees_in_its_parts_print_orientation(self):
        # The base prints as assembled; the lid turns over about y onto its top, which flips z.
        self.assertNotIn("base", TURN_ABOUT_Y)
        self.assertEqual(TURN_ABOUT_Y["lid"], 180.0)
        self.assertFalse({"base", "lid"} & set(TURN_ABOUT_X))
        flip = {"base": 1.0, "lid": -1.0}
        limit = -math.sin(math.radians(d.MAX_OVERHANG_DEGREES)) - 1e-6
        for v in self.vents:
            bb = v.solid(beyond=0.0).BoundingBox()
            with self.subTest(part=v.part, wall=v.wall, at=v.along0):
                faces = [f for f in self.parts[v.part].Faces() if _inside(f.BoundingBox(), bb, 0.05)]
                self.assertGreaterEqual(len(faces), 4, "the slot's faces aren't in the part")
                for f in faces:
                    down = flip[v.part] * f.normalAt().z
                    self.assertGreaterEqual(down, limit, f"a slot face {math.degrees(math.acos(-down)):.0f} degrees "
                                                         "from straight down needs supports")


def _inside(a, b, margin) -> bool:
    return (a.xmin >= b.xmin - margin and a.xmax <= b.xmax + margin and a.ymin >= b.ymin - margin
            and a.ymax <= b.ymax + margin and a.zmin >= b.zmin - margin and a.zmax <= b.zmax + margin)


class LetteringTest(FinishCase):
    def test_the_port_labels_are_the_jacks_names_in_order(self):
        self.assertEqual([(lb.text, lb.x) for lb in port_labels(self.board)],
                         [("SMOKER", 12.5), ("FOOD 1", 22.5), ("FOOD 2", 32.5), ("FOOD 3", 42.5), ("FOOD 4", 52.5)])

    def test_each_label_is_pressed_0_6_mm_into_the_back_wall_centred_over_its_jack(self):
        self.assertEqual(d.LETTERING_DEPTH, 0.6)
        depth, y = d.LETTERING_DEPTH, self.w.outer_y
        hole_top = p.JACK_AXIS_Z + jack_hole_radius()
        z1 = min(v.z0 for v in lid_vents(self.board)) - 1.0
        half = 5.0  # half the jacks' 10 mm pitch
        for label in port_labels(self.board):
            with self.subTest(label=label.text):
                x = label.x
                missing = box(x - half, y - depth + EPS, hole_top, x + half, y - EPS, z1).cut(self.lid)
                self.assertGreater(missing.Volume(), 1.0, "no label")
                bb = missing.BoundingBox()
                self.assertAlmostEqual((bb.xmin + bb.xmax) / 2, x, delta=0.05, msg="not centred over the jack")
                self.assertGreater(bb.xmin, x - half + 0.5, "it runs into the next jack's label")
                self.assertLess(bb.xmax, x + half - 0.5, "it runs into the next jack's label")
                self.assertGreater(bb.zmin, hole_top, "not above the jack's hole")
                self.assertHits(box(x - half, y - depth + EPS, hole_top, x + half, y - depth + 0.1, z1).cut(self.lid),
                                box(x - half, y - depth + EPS, hole_top, x + half, y - depth + 0.1, z1),
                                "not pressed 0.6 mm in")
                self.assertSolid(self.lid, box(x - half, self.w.inner_y + EPS, hole_top + EPS, x + half,
                                               y - depth - EPS, z1), "the label cuts into the wall past 0.6 mm")

    def test_the_wordmark_is_pressed_0_6_mm_into_the_front_below_the_window(self):
        f, lay = self.face, self.lay
        cu, cv = lay.plate_centre
        window_bottom = cv - lay.opening[1] / 2
        depth = d.LETTERING_DEPTH

        def face_box(u0, v0, n0, u1, v1, n1):
            return f.place(box(u0, v0, n0, u1, v1, n1))

        # Up to 1 mm under the window: the opening's lower edge leans back into the lid below it (case.lid).
        layer = face_box(self.w.x0 + 1, 0.5, -depth + EPS, self.w.x1 - 1, window_bottom - 1.0, -EPS)
        missing = layer.cut(self.lid)
        self.assertGreater(missing.Volume(), 10.0, "no wordmark")
        bb = missing.BoundingBox()
        self.assertAlmostEqual((bb.xmin + bb.xmax) / 2, cu, delta=0.05, msg="not centred under the window")
        self.assertLess(bb.zmax, f.point(cu, window_bottom, 0).z - 1.0, "not below the window")
        self.assertGreater(bb.xmax - bb.xmin, 30.0, "too small to read")
        u, v = wordmark_centre(self.board)
        self.assertAlmostEqual(u, cu)
        self.assertSolid(self.lid, face_box(bb.xmin - 1, v - d.WORDMARK_SIZE, -depth - 0.5, bb.xmax + 1,
                                            v + d.WORDMARK_SIZE, -depth - EPS), "pressed in past 0.6 mm")

    def test_the_lettering_reads_the_right_way_round_from_outside(self):
        # An L: its stem at the start of the line, its foot at the bottom. The board frame is the real
        # one mirrored in y, so from outside the back x runs to the viewer's right, and from in front to
        # their left.
        def halves(cutter, axis, mid):
            lo = box(-FAR, -FAR, -FAR, *(FAR if a != axis else mid for a in "xyz"))
            return cutter.intersect(lo).Volume(), cutter.cut(lo).Volume()

        # The real cutters, with an L for their text.
        el = wordmark_cutter(self.board, "L")
        bb = el.BoundingBox()
        start, end = halves(el, "x", (bb.xmin + bb.xmax) / 2)[::-1]  # the line starts at the viewer's left: +x
        self.assertGreater(start, 2 * end, "the wordmark is mirrored")
        bottom, top = halves(el, "z", (bb.zmin + bb.zmax) / 2)
        self.assertGreater(bottom, 1.5 * top, "the wordmark is upside down")

        first = port_labels(self.board)[0]
        back = label_cutter(self.board, Label("L", first.x, first.z0))
        bb = back.BoundingBox()
        start, end = halves(back, "z", (bb.zmin + bb.zmax) / 2)  # reading upward
        self.assertGreater(start, 2 * end, "the labels are mirrored")
        top, bottom = halves(back, "x", (bb.xmin + bb.xmax) / 2)  # its top toward the viewer's left: -x
        self.assertGreater(bottom, 1.5 * top, "the labels are upside down")


class OpeningTest(FinishCase):
    """No opening of any kind faces up: rain falling straight down, anywhere over the case, meets the
    base, the lid, the plate or the display (its bezel, board and screws close the window) before it
    reaches the inside. Run for every display profile. The rain is 0.2 mm lines on a PITCH grid, so
    an opening needs to be under about 2 mm across to slip between them."""

    PITCH = 2.0

    def test_rain_falling_straight_down_never_reaches_the_inside(self):
        w, f, lay = self.w, self.face, self.lay
        o, s = outline(w), self.seat
        top = f.top_z + 5
        inside = box(s.inner_x, o.front_inner_y, w.floor_top_z, o.right_inner_x, w.inner_y, w.split_z).fuse(
            box(lay.inner_x0, -FAR, w.split_z - 1, lay.inner_x1, w.inner_y, f.top_z - d.TOP).intersect(
                f.place(box(-FAR, -FAR, -FAR, FAR, FAR, -lay.face_thickness))))
        lines, x = [], w.x0 + 0.37
        while x < w.x1:
            y = f.y0 + 0.41
            while y < w.outer_y:
                lines.append(box(x - 0.1, y - 0.1, w.floor_bottom_z - 1, x + 0.1, y + 0.1, top))
                y += self.PITCH
            x += self.PITCH
        rain = cq.Compound.makeCompound(lines)
        case = self.base.fuse(self.lid)
        for name, pr in PROFILES.items():
            with self.subTest(profile=name):
                module = display_module(pr, self.board)
                closed = case.fuse(plate(pr, self.board).val(), module["bezel"], module["board"])
                nb = -lay.face_thickness - pr.front_height - pr.board_thickness
                for u, v in display_holes(pr, self.board):
                    closed = closed.fuse(f.place(z_cylinder(u, v, p.M25_CLEARANCE_DIAMETER / 2, nb, -d.FACE_SKIN)))
                falling = [seg for seg in rain.cut(closed).Solids() if seg.BoundingBox().zmax > top - EPS]
                self.assertEqual(len(falling), len(lines))
                wet = cq.Compound.makeCompound(falling).intersect(inside)
                if wet.Volume() >= VOL:
                    self.fail(f"rain reaches the inside, round {wet.BoundingBox().center}")


if __name__ == "__main__":
    unittest.main()
