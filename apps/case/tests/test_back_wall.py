"""The back-wall test piece against the HAT's board file (#535).

The piece is built in its assembled position, in the HAT board frame, and the tests ask the solid
model about it: probes that must meet no material, and probes that must. They don't check how
CadQuery built it.
"""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import cadquery as cq  # noqa: E402

from case import design as d  # noqa: E402
from case import parts as p  # noqa: E402
from case.backwall import covered_ports, layout  # noqa: E402
from case.base import back_wall_test_piece  # noqa: E402
from case.board import read_board  # noqa: E402
from case.build import PARTS, TURN_ABOUT_X, TURN_ABOUT_Y, export, on_the_bed  # noqa: E402
from case.stl import open_edges, triangles  # noqa: E402

EPS = 0.02  # probes stand this far inside the limit they test
VOL = 1e-6  # mm^3: a probe "meets no material" below this
# The share of a part's footprint its face on the bed covers, where it is less than half. The lid prints
# on its flat top, which is a fifth of its footprint: the sloped face rises from it at 40 degrees from
# vertical, inside the 45 degree overhang (test_lid.py checks the top's share stays at that).
BED_SHARE = {"lid": 0.2}


def box(x0, y0, z0, x1, y1, z1) -> cq.Shape:
    return cq.Solid.makeBox(x1 - x0, y1 - y0, z1 - z0, cq.Vector(x0, y0, z0))


def y_cylinder(x, z, r, y0, y1) -> cq.Shape:
    return cq.Solid.makeCylinder(r, y1 - y0, cq.Vector(x, y0, z), cq.Vector(0, 1, 0))


def z_cylinder(x, y, r, z0, z1) -> cq.Shape:
    return cq.Solid.makeCylinder(r, z1 - z0, cq.Vector(x, y, z0))


class BackWallTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.board = read_board()
        cls.wall = layout(cls.board)
        cls.piece = back_wall_test_piece(cls.board).val()

    def overlap(self, probe: cq.Shape) -> float:
        return self.piece.intersect(probe).Volume()

    def assertClear(self, probe, msg):
        self.assertLess(self.overlap(probe), VOL, msg)

    def assertHits(self, probe, msg):
        self.assertGreater(self.overlap(probe), VOL, msg)

    def test_is_one_valid_solid(self):
        self.assertTrue(self.piece.isValid())
        self.assertEqual(len(self.piece.Solids()), 1)

    def test_spans_the_case_width_up_to_the_split_at_the_jack_axis(self):
        bb = self.piece.BoundingBox()
        self.assertAlmostEqual(bb.zmax, p.JACK_AXIS_Z, delta=1e-3)
        self.assertLess(bb.xmin, -p.PI_MICRO_SD_PAST_EDGE - d.CLEARANCE)
        self.assertGreater(bb.xmax, p.PI_LENGTH + p.PI_RIGHT_PORTS_PAST_EDGE + d.CLEARANCE)
        self.assertAlmostEqual(self.wall.outer_y - self.wall.inner_y, d.WALL, delta=1e-6)

    def test_each_jacks_barrel_extended_out_through_the_wall_meets_no_material(self):
        r = p.JACK_NOSE_DIAMETER / 2
        for jack in self.board.jacks.values():
            with self.subTest(jack=jack.label):
                base = jack.nose_tip_y - p.JACK_NOSE_LENGTH
                self.assertClear(y_cylinder(jack.axis_x, p.JACK_AXIS_Z, r, base, self.wall.outer_y + 20),
                                 "the barrel hits the wall")

    def test_each_jack_hole_clears_its_nose_by_the_set_clearance_and_no_more(self):
        r = p.JACK_NOSE_DIAMETER / 2
        y0, y1 = self.wall.inner_y - 1, self.wall.outer_y + 1
        for jack in self.board.jacks.values():
            with self.subTest(jack=jack.label):
                self.assertClear(y_cylinder(jack.axis_x, p.JACK_AXIS_Z, r + d.CLEARANCE - EPS, y0, y1),
                                 "the hole is tighter than the clearance")
                self.assertHits(y_cylinder(jack.axis_x, p.JACK_AXIS_Z, r + d.CLEARANCE + 0.2, y0, y1),
                                "the hole is more than 0.2 mm looser than the clearance")

    def test_jack_holes_are_lower_halves_open_at_the_split(self):
        # Under each jack the wall is there; straight above the hole, at the split, it is open.
        for jack in self.board.jacks.values():
            with self.subTest(jack=jack.label):
                bottom = p.JACK_AXIS_Z - p.JACK_NOSE_DIAMETER / 2 - d.CLEARANCE
                self.assertHits(box(jack.axis_x - 0.5, self.wall.inner_y, bottom - 1,
                                    jack.axis_x + 0.5, self.wall.outer_y, bottom - EPS), "no wall under the jack")

    def test_usb_c_opening_takes_a_plugs_overmould_on_the_receptacles_axis(self):
        cx = sum(p.PI_USB_C_X) / 2
        cz = p.PI_USB_C_HEIGHT / 2
        half_w = p.USB_C_OVERMOULD[0] / 2 + d.CLEARANCE
        half_h = p.USB_C_OVERMOULD[1] / 2 + d.CLEARANCE
        y0, y1 = p.PI_WIDTH + p.PI_USB_C_PAST_EDGE, self.wall.outer_y + 20
        # The receptacle and a plug's overmould pass straight out through the wall.
        self.assertClear(box(p.PI_USB_C_X[0], p.PI_WIDTH, 0, p.PI_USB_C_X[1], y1, p.PI_USB_C_HEIGHT),
                         "the receptacle meets the wall")
        self.assertClear(box(cx - half_w + EPS, y0, cz - half_h + EPS, cx + half_w - EPS, y1, cz + half_h - EPS),
                         "a plug's overmould meets the wall")
        # Each edge of the opening sits within 0.2 mm of where it should: the opening is centred on
        # the receptacle, not just big.
        m = 0.2
        sides = {
            "left": (cx - half_w - m - 0.5, cz - 1, cx - half_w - m, cz + 1),
            "right": (cx + half_w + m, cz - 1, cx + half_w + m + 0.5, cz + 1),
            "bottom": (cx - 1, cz - half_h - m - 0.5, cx + 1, cz - half_h - m),
            "top": (cx - 1, cz + half_h + m, cx + 1, cz + half_h + m + 0.5),
        }
        for side, (x0, z0, x1, z1) in sides.items():
            with self.subTest(side=side):
                self.assertHits(box(x0, self.wall.inner_y, z0, x1, self.wall.outer_y, z1),
                                f"no wall within 0.2 mm past the opening's {side} edge")

    def test_covered_ports_sit_in_pockets_that_do_not_go_through(self):
        for name, x0, z0, x1, z1, reach_y in covered_ports():
            with self.subTest(port=name):
                c = d.CLEARANCE - EPS
                self.assertGreater(reach_y + d.CLEARANCE, p.PI_WIDTH)
                self.assertClear(box(x0 - c, p.PI_WIDTH, z0 - c, x1 + c, reach_y + c, z1 + c),
                                 "the port meets the wall")
                # The pocket is a recess in the inside face, so it exists...
                self.assertClear(box(x0, self.wall.inner_y, z0, x1, self.wall.inner_y + d.POCKET_MIN_DEPTH - EPS, z1),
                                 "no pocket in the inside face")
                # ...and the wall's outer skin in front of the port is whole.
                skin = box(x0 - c, self.wall.outer_y - 0.5, z0 - c, x1 + c, self.wall.outer_y, z1 + c)
                self.assertAlmostEqual(self.overlap(skin), skin.Volume(), delta=1e-3, msg="a hole through the wall")

    def test_h3_and_h4_holes_line_up_with_the_board_and_take_an_m25_screw_from_below(self):
        r = p.M25_CLEARANCE_DIAMETER / 2
        bb = self.piece.BoundingBox()
        for ref in ("H3", "H4"):
            x, y = self.board.holes[ref]
            with self.subTest(hole=ref):
                self.assertClear(z_cylinder(x, y, r - EPS, bb.zmin - 1, bb.zmax + 1), "the hole is blocked")
                self.assertHits(z_cylinder(x, y, r + 0.2, bb.zmin, p.PI_UNDERSIDE_Z),
                                "the hole is more than 0.2 mm oversized")
                # The countersink opens on the underside: a screw head fits flush.
                head = cq.Solid.makeCone(p.M25_HEAD_DIAMETER / 2 - EPS, 0, p.M25_HEAD_DIAMETER / 2 - EPS,
                                         cq.Vector(x, y, bb.zmin))
                self.assertClear(head, "no countersink for the screw head")
                # The boss's top meets the Pi 4's underside, at the hole.
                self.assertHits(box(x + r + 0.2, y - 0.2, p.PI_UNDERSIDE_Z - 0.2, x + r + 0.6, y + 0.2,
                                    p.PI_UNDERSIDE_Z), "no boss up to the Pi 4")
                self.assertClear(z_cylinder(x, y, d.BOSS_DIAMETER / 2 + 0.5, p.PI_UNDERSIDE_Z, p.PI_UNDERSIDE_Z + 1),
                                 "the boss stands above the Pi 4's underside")

    def test_the_piece_clears_the_pi_4_and_the_hat(self):
        c = d.CLEARANCE - EPS
        pi = box(-c, -c, p.PI_UNDERSIDE_PARTS_Z - c, p.PI_LENGTH + c, p.PI_WIDTH + c, 0 + c)
        hat = box(-c, -c, p.HAT_UNDERSIDE_Z - c, self.board.width + c, self.board.height + c, p.HAT_TOP_Z + c)
        # The bosses meet the Pi 4 by design, at its holes; everything else keeps the clearance.
        for ref in ("H3", "H4"):
            x, y = self.board.holes[ref]
            pi = pi.cut(z_cylinder(x, y, d.BOSS_DIAMETER / 2 + 0.01, p.PI_UNDERSIDE_PARTS_Z - 1, p.PI_UNDERSIDE_Z))
        self.assertClear(pi, "the piece meets the Pi 4")
        self.assertClear(hat, "the piece meets the HAT")


class PrintTest(unittest.TestCase):
    def test_the_print_is_the_real_stack_not_its_mirror_image(self):
        # The HAT board frame, seen from above as KiCad draws it, has x to the right and y down the
        # screen toward the jack edge, with z up out of the screen: a left-handed frame. A slicer's
        # frame is right-handed, so the printed part must be the board-frame model mirrored, or the
        # USB-C opening and the pockets land at the wrong end of the wall.
        # Four marker cubes of different sizes: the origin, +x, +y (toward the jack edge) and +z.
        markers = [((0, 0, 0), 1.0), ((20, 0, 0), 2.0), ((0, 20, 0), 3.0), ((0, 0, 20), 4.0)]
        solids = [cq.Solid.makeBox(s, s, s, cq.Vector(x - s / 2, y - s / 2, z - s / 2)) for (x, y, z), s in markers]
        placed = on_the_bed(cq.Workplane().add(cq.Compound.makeCompound(solids))).val().Solids()
        by_size = sorted(placed, key=lambda s: s.Volume())
        o, x, y, z = (s.Center() for s in by_size)
        handedness = (x - o).cross(y - o).dot(z - o)
        self.assertLess(handedness, 0, "the print is the mirror image of the board")
        # Mirrored, not squashed: the distances between the markers are kept.
        self.assertAlmostEqual((y - o).Length, 20.0, delta=1e-6)


    def test_every_part_fits_the_bed_flat_face_down_and_its_stl_is_watertight(self):
        with tempfile.TemporaryDirectory() as tmp:
            for name, build in PARTS.items():
                with self.subTest(part=name):
                    part = on_the_bed(build(), TURN_ABOUT_Y.get(name, 0.0), TURN_ABOUT_X.get(name, 0.0)).val()
                    bb = part.BoundingBox()
                    for size, bed in zip((bb.xlen, bb.ylen, bb.zlen), d.PRINT_BED, strict=True):
                        self.assertLessEqual(size, bed)
                    self.assertAlmostEqual(bb.zmin, 0.0, delta=1e-6)
                    # A flat face on the bed: a downward plane at z = 0 covering most of the footprint.
                    down = [f for f in part.Faces() if f.geomType() == "PLANE"
                            and f.normalAt().z < -0.999 and abs(f.Center().z) < 1e-6]
                    share = BED_SHARE.get(name, 0.5)
                    self.assertGreater(sum(f.Area() for f in down), share * bb.xlen * bb.ylen,
                                       "no flat face on the bed")

                    stl, threemf = export(name, build(), Path(tmp))
                    tris = triangles(stl)
                    self.assertGreater(len(tris), 100)
                    self.assertEqual(open_edges(tris), [], "the STL is not watertight")
                    self.assertGreater(threemf.stat().st_size, 0)


if __name__ == "__main__":
    unittest.main()
