"""The button-wall test piece and the captive button cap against the HAT's board file (#536).

Both parts are built in their assembled positions, in the HAT board frame, and the tests ask the
solid model about them: probes that must meet no material, and probes that must. SW1's plunger is a
Ø3.5 cylinder on its axis, from its tip (read off the board) to the switch body's front face.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import cadquery as cq  # noqa: E402

from case import design as d  # noqa: E402
from case import parts as p  # noqa: E402
from case.base import button_wall_test_piece  # noqa: E402
from case.board import BOARD_FILE, _Reader, read_board  # noqa: E402
from case.buttonwall import button_cap, seat  # noqa: E402

EPS = 0.02
VOL = 1e-6


def box(x0, y0, z0, x1, y1, z1) -> cq.Shape:
    return cq.Solid.makeBox(x1 - x0, y1 - y0, z1 - z0, cq.Vector(x0, y0, z0))


def x_cylinder(y, z, r, x0, x1) -> cq.Shape:
    return cq.Solid.makeCylinder(r, x1 - x0, cq.Vector(x0, y, z), cq.Vector(1, 0, 0))


def z_cylinder(x, y, r, z0, z1) -> cq.Shape:
    return cq.Solid.makeCylinder(r, z1 - z0, cq.Vector(x, y, z0))


def overlap(a: cq.Shape, b: cq.Shape) -> float:
    return a.intersect(b).Volume()


class ButtonWallTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.board = read_board()
        cls.seat = seat(cls.board)
        cls.piece = button_wall_test_piece(cls.board).val()
        cls.cap = button_cap(cls.board).val()
        sw1 = cls.board.parts["SW1"].fab
        cls.tip_x = sw1[0]
        cls.axis_y = (sw1[1] + sw1[3]) / 2
        cls.axis_z = p.HAT_TOP_Z + p.BUTTON_AXIS_ABOVE_HAT
        cls.body_x = cls.tip_x + p.BUTTON_PLUNGER_PROUD
        cls.plunger = x_cylinder(cls.axis_y, cls.axis_z, p.BUTTON_PLUNGER_DIAMETER / 2, cls.tip_x, cls.body_x)
        cls.body = box(cls.body_x, sw1[1], p.HAT_TOP_Z, sw1[2], sw1[3], p.HAT_TOP_Z + 2 * p.BUTTON_AXIS_ABOVE_HAT)

    def pressed(self, by: float) -> cq.Shape:
        return self.cap.translate(cq.Vector(by, 0, 0))

    def test_both_parts_are_one_valid_solid_each(self):
        for name, part in (("wall", self.piece), ("cap", self.cap)):
            with self.subTest(part=name):
                self.assertTrue(part.isValid())
                self.assertEqual(len(part.Solids()), 1)

    def test_the_plunger_numbers_agree_with_the_board_files_fab_drawing(self):
        r = _Reader(BOARD_FILE.read_text())
        xs = sorted({round(x, 3) for x, _ in r.board_points(r.footprints["SW1"], "Fab")})
        self.assertAlmostEqual(xs[0], self.tip_x, delta=1e-3)
        self.assertAlmostEqual(xs[1] - xs[0], p.BUTTON_PLUNGER_PROUD, delta=1e-3, msg="the body's front face")
        self.assertAlmostEqual(self.axis_y, 20.0, delta=1e-3)

    def test_the_cap_is_on_the_plungers_axis(self):
        bb = self.cap.BoundingBox()
        self.assertAlmostEqual((bb.ymin + bb.ymax) / 2, self.axis_y, delta=1e-3)
        self.assertAlmostEqual((bb.zmin + bb.zmax) / 2, self.axis_z, delta=1e-3)
        self.assertAlmostEqual(bb.ylen, bb.zlen, delta=1e-3, msg="round about the axis")
        # The whole of the plunger's face meets the cap's inner face: a press can't slip off the plunger.
        face = x_cylinder(self.axis_y, self.axis_z, p.BUTTON_PLUNGER_DIAMETER / 2, self.tip_x, self.tip_x + 0.05)
        self.assertAlmostEqual(overlap(self.pressed(d.BUTTON_REST_GAP + 0.05), face), face.Volume(), delta=1e-6)

    def test_the_seat_is_on_the_plungers_axis(self):
        # A probe just inside the hole's edge passes through the wall; one just outside meets it.
        r = d.BUTTON_HOLE_DIAMETER / 2
        x0, x1 = self.seat.outer_x - 1, self.seat.inner_x + 1
        self.assertLess(overlap(self.piece, x_cylinder(self.axis_y, self.axis_z, r - EPS, x0, x1)), VOL)
        for dy, dz in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            with self.subTest(side=(dy, dz)):
                y, z = self.axis_y + dy * (r + 0.1), self.axis_z + dz * (r + 0.1)
                self.assertGreater(overlap(self.piece, x_cylinder(y, z, 0.05, x0, x1)), VOL,
                                   "no wall at the hole's edge")

    def test_at_rest_the_outer_face_is_1_mm_below_the_wall_and_the_cap_is_clear_of_the_plunger(self):
        bb = self.cap.BoundingBox()
        self.assertAlmostEqual(bb.xmin, self.seat.outer_x + d.BUTTON_CAP_RECESS, delta=1e-6)
        # The wall's outer face round the hole is at outer_x: material just inside it, none outside.
        y, z = self.axis_y, self.axis_z
        self.assertGreater(overlap(self.piece, box(self.seat.outer_x, y - 4, z - 4, self.seat.outer_x + EPS,
                                                   y + 4, z - 2.5)), VOL, "no wall face at outer_x")
        self.assertLess(overlap(self.piece, box(self.seat.outer_x - 5, y - 10, -10, self.seat.outer_x - EPS,
                                                y + 10, 30)), VOL, "material outside the wall by the button")
        self.assertLess(overlap(self.cap, self.plunger), VOL, "the cap presses the button at rest")
        # Just clear: the gap to the plunger's tip is no more than the rest gap.
        self.assertAlmostEqual(self.tip_x - bb.xmax, d.BUTTON_REST_GAP, delta=1e-6)
        self.assertLess(overlap(self.cap, self.piece), VOL, "the cap is jammed in its seat")

    def test_pressed_as_deep_as_its_recess_the_cap_drives_the_plunger_through_its_full_travel(self):
        # #536 says "pressed until its outer face is level with the wall". The face starts 1 mm inside
        # the wall and a press moves it further in, so it can't come level; the press tested is the
        # recess's own depth, 1 mm: the fingertip in the hole as far as the cap sits in the wall.
        pressed = self.pressed(d.BUTTON_CAP_RECESS)
        # The pressed cap reaches through the plunger's whole worst-case travel...
        travel = x_cylinder(self.axis_y, self.axis_z, p.BUTTON_PLUNGER_DIAMETER / 2,
                            self.tip_x, self.tip_x + p.BUTTON_TRAVEL_MAX)
        self.assertAlmostEqual(overlap(pressed, travel), travel.Volume(), delta=1e-6)
        # ...and slides there without meeting the wall, and never reaches the switch body.
        self.assertLess(overlap(pressed, self.piece), VOL, "the cap binds in its seat")
        self.assertLess(overlap(pressed, self.body), VOL, "the cap presses on the switch body")

    def test_the_flange_cant_pass_through_the_hole(self):
        # The cap fits only from inside: its widest part is inside the wall's inner face...
        bb = self.cap.BoundingBox()
        self.assertGreater(bb.zlen, d.BUTTON_HOLE_DIAMETER + 1.0)
        self.assertLess(overlap(self.piece, x_cylinder(self.axis_y, self.axis_z, bb.zlen / 2 - EPS,
                                                         self.seat.inner_x, self.seat.inner_x + 5)), VOL)
        # ...and pulled outward from rest it meets the wall at once.
        self.assertGreater(overlap(self.pressed(-0.05), self.piece), VOL, "the cap can fall out")

    def test_the_cap_clears_the_hat_through_its_whole_stroke(self):
        hat = box(0, 0, p.HAT_UNDERSIDE_Z, self.board.width, self.board.height, p.HAT_TOP_Z + d.CLEARANCE - EPS)
        for by in (0.0, 1.0):
            with self.subTest(pressed=by):
                self.assertLess(overlap(self.pressed(by), hat), VOL)

    def test_the_micro_sd_card_does_not_touch_the_wall(self):
        c = d.CLEARANCE - EPS
        half = p.MICRO_SD_CARD_WIDTH / 2
        y = p.PI_MICRO_SD_CENTRE_Y_ESTIMATE
        card = box(-p.PI_MICRO_SD_PAST_EDGE - c, y - half - c, p.PI_UNDERSIDE_PARTS_Z - c, 0, y + half + c,
                   p.PI_UNDERSIDE_Z)
        self.assertLess(overlap(self.piece, card), VOL, "the card meets the wall")
        # It's a pocket in the inside face: the wall's outer skin in front of the card is whole.
        skin = box(self.seat.outer_x, y - half, p.PI_UNDERSIDE_PARTS_Z, self.seat.outer_x + d.WALL, y + half,
                   p.PI_UNDERSIDE_Z)
        self.assertAlmostEqual(overlap(self.piece, skin), skin.Volume(), delta=1e-3, msg="a hole through the wall")

    def test_h1_and_h3_holes_line_up_with_the_board_and_take_an_m25_screw_from_below(self):
        r = p.M25_CLEARANCE_DIAMETER / 2
        bb = self.piece.BoundingBox()
        for ref in ("H1", "H3"):
            x, y = self.board.holes[ref]
            with self.subTest(hole=ref):
                self.assertLess(overlap(self.piece, z_cylinder(x, y, r - EPS, bb.zmin - 1, bb.zmax + 1)), VOL)
                self.assertGreater(overlap(self.piece, z_cylinder(x, y, r + 0.2, bb.zmin, p.PI_UNDERSIDE_Z)), VOL,
                                   "the hole is more than 0.2 mm oversized")
                head = cq.Solid.makeCone(p.M25_HEAD_DIAMETER / 2 - EPS, 0, p.M25_HEAD_DIAMETER / 2 - EPS,
                                         cq.Vector(x, y, bb.zmin))
                self.assertLess(overlap(self.piece, head), VOL, "no countersink for the screw head")
                self.assertGreater(overlap(self.piece, box(x + r + 0.2, y - 0.2, p.PI_UNDERSIDE_Z - 0.2,
                                                           x + r + 0.6, y + 0.2, p.PI_UNDERSIDE_Z)), VOL,
                                   "no boss up to the Pi 4")

    def test_a_rest_gap_that_would_put_the_wall_into_the_boards_clearance_is_refused(self):
        # With no rest gap the flange's outer face, and so the wall's inner face, sits 0.15 mm off the
        # boards' edge: inside the 0.3 mm clearance.
        with mock.patch.object(d, "BUTTON_REST_GAP", 0.0), self.assertRaisesRegex(ValueError, "clear the boards"):
            button_wall_test_piece(self.board)

    def test_the_wall_stops_at_the_split_and_clears_the_pi_4_and_the_hat(self):
        self.assertAlmostEqual(self.piece.BoundingBox().zmax, p.JACK_AXIS_Z, delta=1e-3)
        c = d.CLEARANCE - EPS
        pi = box(-c, -c, p.PI_UNDERSIDE_PARTS_Z - c, p.PI_LENGTH + c, p.PI_WIDTH + c, 0 + c)
        hat = box(-c, -c, p.HAT_UNDERSIDE_Z - c, self.board.width + c, self.board.height + c, p.HAT_TOP_Z + c)
        for ref in ("H1", "H3"):
            x, y = self.board.holes[ref]
            pi = pi.cut(z_cylinder(x, y, d.BOSS_DIAMETER / 2 + 0.01, p.PI_UNDERSIDE_PARTS_Z - 1, p.PI_UNDERSIDE_Z))
        self.assertLess(overlap(self.piece, pi), VOL, "the piece meets the Pi 4")
        self.assertLess(overlap(self.piece, hat), VOL, "the piece meets the HAT")


if __name__ == "__main__":
    unittest.main()
