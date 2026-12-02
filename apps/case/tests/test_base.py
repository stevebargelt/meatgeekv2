"""The base and the stack model against the HAT's board file (#537).

The base is built in its assembled position, in the HAT board frame, and the tests ask the solid
model about it: the stack model (case.stack), grown by the clearance, must meet none of it, and
probes check each hole and recess where the board file and the parts' numbers put it. The test
pieces' own tests (test_back_wall.py, test_button_wall.py) run on sections of this same base; the
bed fit and the watertight STL are in test_back_wall.py's PrintTest, which builds every part.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import cadquery as cq  # noqa: E402

from case import design as d  # noqa: E402
from case import parts as p  # noqa: E402
from case.backwall import display_room_width, jack_hole_radius, layout, usb_c_opening  # noqa: E402
from case.base import (  # noqa: E402
    back_wall_section,
    back_wall_test_piece,
    base,
    button_wall_section,
    button_wall_test_piece,
    counterbore_radius,
    feet,
    lid_screws,
    outline,
)
from case.board import HOLES, read_board  # noqa: E402
from case.buttonwall import seat  # noqa: E402
from case.finish import base_vents  # noqa: E402
from case.stack import stack  # noqa: E402

EPS = 0.02
VOL = 1e-6


def box(x0, y0, z0, x1, y1, z1) -> cq.Shape:
    return cq.Solid.makeBox(x1 - x0, y1 - y0, z1 - z0, cq.Vector(x0, y0, z0))


def z_cylinder(x, y, r, z0, z1) -> cq.Shape:
    return cq.Solid.makeCylinder(r, z1 - z0, cq.Vector(x, y, z0))


class BaseTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.board = read_board()
        cls.w = layout(cls.board)
        cls.seat = seat(cls.board)
        cls.o = outline(cls.w)
        cls.base = base(cls.board).val()

    def overlap(self, probe: cq.Shape) -> float:
        return self.base.intersect(probe).Volume()

    def assertClear(self, probe, msg):
        self.assertLess(self.overlap(probe), VOL, msg)

    def assertHits(self, probe, msg):
        self.assertGreater(self.overlap(probe), VOL, msg)

    def assertSolid(self, probe, msg):
        self.assertAlmostEqual(self.overlap(probe), probe.Volume(), delta=1e-3, msg=msg)

    def test_is_one_valid_solid(self):
        self.assertTrue(self.base.isValid())
        self.assertEqual(len(self.base.Solids()), 1)

    def test_the_stack_overlaps_the_base_by_zero_volume_with_the_clearance_applied(self):
        for name, part in stack(self.board, d.CLEARANCE - EPS).items():
            with self.subTest(part=name):
                self.assertClear(part, "meets the base")

    def test_the_stack_model_has_every_part_the_issue_names(self):
        names = set(stack(self.board))
        for name in ("Pi 4 board", "USB-C", "USB-A and Ethernet", "standoff H1", "HAT", "SMOKER nose",
                     "FOOD 4 body", "header J8", "header J9", "SW1", "heatsink", "Dupont plug on J8"):
            self.assertIn(name, names)
        heatsink = stack(self.board)["heatsink"].BoundingBox()
        self.assertAlmostEqual(heatsink.zlen, p.HEATSINK_MAX_HEIGHT, delta=1e-6)
        processor = stack(self.board)["processor"].BoundingBox()
        self.assertAlmostEqual(heatsink.zmin, processor.zmax, delta=1e-6, msg="the heatsink sits on the processor")
        self.assertLess(heatsink.zmax, p.HAT_UNDERSIDE_Z, "a 7 mm heatsink fits under the HAT")

    def test_the_walls_rise_to_the_split_at_the_jack_axis(self):
        self.assertAlmostEqual(self.base.BoundingBox().zmax, p.JACK_AXIS_Z, delta=1e-6)
        top = (p.JACK_AXIS_Z - 0.5, p.JACK_AXIS_Z)
        walls = {
            "front": (30, self.o.front_outer_y, 40, self.o.front_inner_y),
            "back": (60, self.w.inner_y, 62, self.w.outer_y),
            "left": (self.seat.outer_x, 0, self.seat.inner_x, 10),
            "right": (self.o.right_inner_x, 10, self.w.x1, 40),
        }
        for name, (x0, y0, x1, y1) in walls.items():
            with self.subTest(wall=name):
                self.assertSolid(box(x0, y0, top[0], x1, y1, top[1]), "the wall stops short of the split")

    def test_the_front_wall_is_whole_and_leaves_room_in_front_of_the_boards(self):
        self.assertAlmostEqual(self.o.front_inner_y, -d.CLEARANCE - d.FRONT_ROOM, delta=1e-6)
        self.assertSolid(box(self.seat.inner_x + 12, self.o.front_outer_y, self.w.floor_top_z,
                             self.o.right_inner_x - 12, self.o.front_inner_y, p.JACK_AXIS_Z), "a hole in the front")
        self.assertClear(box(self.seat.inner_x + 12, self.o.front_inner_y + EPS, self.w.floor_top_z + EPS,
                             self.o.right_inner_x - 12, -d.CLEARANCE, p.JACK_AXIS_Z), "the front room is not clear")

    def test_the_right_end_is_closed_and_clears_the_usb_a_and_ethernet_stack(self):
        # The right end stands past the ports by their clearance, or further out where the widest
        # display needs the room between the lid's walls (case.lid), whichever is more.
        self.assertGreaterEqual(self.o.right_inner_x, p.PI_LENGTH + p.PI_RIGHT_PORTS_PAST_EDGE + d.CLEARANCE - 1e-6)
        self.assertAlmostEqual(self.o.right_inner_x, max(p.PI_LENGTH + p.PI_RIGHT_PORTS_PAST_EDGE + d.CLEARANCE,
                                                         self.w.x0 + d.WALL + display_room_width()), delta=1e-6)
        # Clear up to the ports' 16 mm height, 3.0 mm past the Pi's edge, plus the clearance...
        self.assertClear(box(p.PI_LENGTH, 0, 0, self.o.right_inner_x - EPS, p.PI_WIDTH,
                             p.PI_USB_A_HEIGHT + d.CLEARANCE), "the right end meets the ports")
        # ...and closed: the wall is whole from the floor to the split, all along the end between the
        # two lid screws' columns, but for its vent slots (#539, tests/test_finish.py).
        screws = lid_screws(self.w, self.seat)
        k = counterbore_radius() + d.LID_SCREW_SKIN
        wall = box(self.o.right_inner_x, screws[1].y + k, self.w.floor_top_z, self.w.x1, screws[3].y - k,
                   p.JACK_AXIS_Z)
        for vent in base_vents(self.board):
            if vent.wall == "right":
                wall = wall.cut(vent.solid())
        self.assertLess(wall.Volume(), box(self.o.right_inner_x, screws[1].y + k, self.w.floor_top_z, self.w.x1,
                                           screws[3].y - k, p.JACK_AXIS_Z).Volume() - 1, "no vent slots")
        self.assertSolid(wall, "a hole in the right end")

    def test_the_four_m25_holes_line_up_with_h1_to_h4_and_take_a_screw_from_below(self):
        r = p.M25_CLEARANCE_DIAMETER / 2
        zb = self.w.floor_bottom_z
        for ref in HOLES:
            x, y = self.board.holes[ref]
            with self.subTest(hole=ref):
                self.assertClear(z_cylinder(x, y, r - EPS, zb - 1, p.PI_UNDERSIDE_Z + 1), "the hole is blocked")
                self.assertHits(z_cylinder(x, y, r + 0.2, zb, p.PI_UNDERSIDE_Z), "the hole is oversized or off")
                head = cq.Solid.makeCone(p.M25_HEAD_DIAMETER / 2 - EPS, 0, p.M25_HEAD_DIAMETER / 2 - EPS,
                                         cq.Vector(x, y, zb))
                self.assertClear(head, "no countersink for the screw head")
                # The boss stands up to the Pi 4's underside, which is above the underside parts plus the gap.
                self.assertHits(box(x + r + 0.2, y - 0.2, p.PI_UNDERSIDE_Z - 0.2, x + r + 0.6, y + 0.2,
                                    p.PI_UNDERSIDE_Z), "no boss up to the Pi 4")
        # An M2.5 x 12 countersunk screw, its head flush with the bottom, passes the base and the Pi 4's
        # board and reaches into the standoff: by at least 3 mm, and no more than halfway.
        reach = p.M25_SCREW_LENGTH - (0 - self.base.BoundingBox().zmin)
        self.assertGreaterEqual(reach, 3.0)
        self.assertLessEqual(reach, p.STANDOFF_HEIGHT / 2)

    def test_the_pi_4s_underside_parts_clear_the_floor_by_1_mm(self):
        # Under the middle of the Pi 4, away from the bosses: floor up to 1 mm under the underside
        # parts, and nothing between.
        floor_top = p.PI_UNDERSIDE_PARTS_Z - 1.0
        self.assertSolid(box(20, 15, floor_top - 0.2, 45, 40, floor_top), "the floor stops short")
        self.assertClear(box(20, 15, floor_top + EPS, 45, 40, p.PI_UNDERSIDE_PARTS_Z), "the floor is too high")

    def test_four_counterbored_holes_take_m3_x_8_screws_from_below_into_the_lids_inserts(self):
        screws = lid_screws(self.w, self.seat)
        self.assertEqual(len(screws), 4)
        zb, zt = self.w.floor_bottom_z, p.JACK_AXIS_Z
        rc, rs = counterbore_radius(), p.M3_CLEARANCE_DIAMETER / 2
        # A screw under the web reaches past the top by more than an insert's length.
        self.assertGreaterEqual(p.LID_SCREW_LENGTH - d.LID_SCREW_WEB, p.M3_INSERT_LENGTH)
        for i, sc in enumerate(screws):
            with self.subTest(screw=i):
                self.assertClear(z_cylinder(sc.x, sc.y, p.M3_HEAD_DIAMETER / 2, zb - 1, zt - d.LID_SCREW_WEB - EPS),
                                 "the head can't go up its counterbore")
                self.assertClear(z_cylinder(sc.x, sc.y, rs - EPS, zb - 1, zt + 1), "the shank can't go through")
                self.assertSolid(z_cylinder(sc.x, sc.y, rs + 0.2, zt - d.LID_SCREW_WEB, zt).cut(
                    z_cylinder(sc.x, sc.y, rs + 0.1, zt - d.LID_SCREW_WEB, zt)), "no web round the shank")
                # The column's top is flat at the split all round the hole: the lid's boss sits on it.
                self.assertSolid(z_cylinder(sc.x, sc.y, rc + 1, zt - 0.5, zt).cut(
                    z_cylinder(sc.x, sc.y, rs + 0.1, zt - 1, zt + 1)), "the column's top is not whole")
                # The counterbore keeps a skin all round, so it never opens into the case or out of it.
                self.assertSolid(z_cylinder(sc.x, sc.y, rc + d.LID_SCREW_SKIN - EPS, zb, zt).cut(
                    z_cylinder(sc.x, sc.y, rc + EPS, zb - 1, zt + 1)), "the counterbore breaks through")

    def test_four_shallow_recesses_in_the_bottom_take_10_mm_feet(self):
        zb = self.w.floor_bottom_z
        spots = feet(self.board, self.w, self.seat)
        self.assertEqual(len(spots), 4)
        for x, y in spots:
            with self.subTest(foot=(x, y)):
                self.assertClear(z_cylinder(x, y, p.FOOT_DIAMETER / 2, zb - 1, zb + d.FOOT_RECESS_DEPTH - EPS),
                                 "no recess for the foot")
                self.assertHits(z_cylinder(x, y, p.FOOT_DIAMETER / 2 + d.CLEARANCE + 0.2, zb, zb + 0.5),
                                "the recess is oversized")
                # Above the recess the floor is whole: no screw hole runs into a foot.
                self.assertSolid(z_cylinder(x, y, p.FOOT_DIAMETER / 2 + d.CLEARANCE + 0.5, zb + d.FOOT_RECESS_DEPTH,
                                            zb + d.FLOOR), "a hole in the floor over the foot")
        # The feet stand under all four corners of the boards, not in a huddle.
        xs, ys = [x for x, _ in spots], [y for _, y in spots]
        self.assertLess(min(xs), self.board.holes["H3"][0] + 10)
        self.assertGreater(max(xs), self.board.holes["H4"][0] + 10)
        self.assertLess(min(ys), 0)
        self.assertGreater(max(ys), p.PI_WIDTH - 10)


class TestPieceSectionTest(unittest.TestCase):
    """The test pieces are cuts of the base: each is the base within its bounds, and no more."""

    def test_each_test_piece_is_the_base_within_its_bounds(self):
        board = read_board()
        whole = base(board).val()
        for name, piece, bounds in (("back wall", back_wall_test_piece, back_wall_section),
                                    ("button wall", button_wall_test_piece, button_wall_section)):
            with self.subTest(piece=name):
                x0, y0, x1, y1 = bounds(board)
                cut = whole.intersect(box(x0, y0, -1000, x1, y1, 1000))
                made = piece(board).val()
                self.assertAlmostEqual(made.Volume(), cut.Volume(), delta=1e-3)
                self.assertLess(made.cut(cut).Volume() + cut.cut(made).Volume(), 1e-3)

    def test_the_button_wall_piece_ends_between_the_usb_c_opening_and_the_second_jacks_hole(self):
        board = read_board()
        x1 = button_wall_section(board)[2]
        jacks = sorted(j.axis_x for j in board.jacks.values())
        self.assertGreater(x1, usb_c_opening()[2], "the section cuts the USB-C opening")
        self.assertGreater(x1, jacks[0] + jack_hole_radius(), "the section cuts the first jack's hole")
        self.assertLess(x1, jacks[1] - jack_hole_radius(), "the section cuts the second jack's hole")


if __name__ == "__main__":
    unittest.main()
