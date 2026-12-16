"""The lid, the display profiles and their plates against the HAT's board file (#538).

Every part is built in its assembled position, in the HAT board frame, and the tests ask the solid
model about it, once per display profile. The bed fit and the watertight STL of the lid and every
plate are in test_back_wall.py's PrintTest, which builds every part in case.build.PARTS.
"""

from __future__ import annotations

import math
import sys
import unittest
from dataclasses import replace
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import cadquery as cq  # noqa: E402

from case import design as d  # noqa: E402
from case import parts as p  # noqa: E402
from case.backwall import jack_hole_radius  # noqa: E402
from case.base import base, lid_screws  # noqa: E402
from case.board import read_board  # noqa: E402
from case.build import PARTS, TURN_ABOUT_X, TURN_ABOUT_Y, on_the_bed  # noqa: E402
from case.buttonwall import seat  # noqa: E402
from case.displays import (  # noqa: E402
    EINK_213,
    LCD_2004,
    OLED_242,
    OLED_242_DRAWN,
    OLED_242_IIC,
    PROFILES,
    clip_boxes,
    clip_posts,
)
from case.lid import (  # noqa: E402
    TIP,
    board_back_n,
    cable_exit,
    clip,
    display_holes,
    display_holes_at,
    display_module,
    lid,
    lid_layout,
    on_face,
    plate,
    plate_screws,
)
from case.stack import stack  # noqa: E402

EPS = 0.02
VOL = 1e-6


def box(x0, y0, z0, x1, y1, z1) -> cq.Shape:
    return cq.Solid.makeBox(x1 - x0, y1 - y0, z1 - z0, cq.Vector(x0, y0, z0))


def z_cylinder(x, y, r, z0, z1) -> cq.Shape:
    return cq.Solid.makeCylinder(r, z1 - z0, cq.Vector(x, y, z0))


def y_cylinder(x, z, r, y0, y1) -> cq.Shape:
    return cq.Solid.makeCylinder(r, y1 - y0, cq.Vector(x, y0, z), cq.Vector(0, 1, 0))


def between(a: cq.Vector, b: cq.Vector, r: float) -> cq.Shape:
    return cq.Solid.makeCylinder(r, (b - a).Length, a, b - a)


class LidCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.board = read_board()
        cls.lay = lid_layout(cls.board)
        cls.w = cls.lay.wall
        cls.face = cls.lay.face
        cls.lid = lid(cls.board).val()
        cls.base = base(cls.board).val()

    def on_face(self, shape: cq.Shape) -> cq.Shape:
        return self.face.place(shape)

    def face_box(self, u0, v0, n0, u1, v1, n1) -> cq.Shape:
        return self.on_face(box(u0, v0, n0, u1, v1, n1))

    def face_cylinder(self, u, v, r, n0, n1) -> cq.Shape:
        return self.on_face(z_cylinder(u, v, r, n0, n1))

    def assertClear(self, solid, probe, msg):
        self.assertLess(solid.intersect(probe).Volume(), VOL, msg)

    def assertSolid(self, solid, probe, msg):
        self.assertAlmostEqual(solid.intersect(probe).Volume(), probe.Volume(), delta=1e-3, msg=msg)


class LidTest(LidCase):
    def test_is_one_valid_solid(self):
        self.assertTrue(self.lid.isValid())
        self.assertEqual(len(self.lid.Solids()), 1)

    def test_closes_onto_the_base_at_the_split_with_no_gap(self):
        zs = p.JACK_AXIS_Z
        lb, bb = self.lid.BoundingBox(), self.base.BoundingBox()
        self.assertAlmostEqual(lb.zmin, zs, delta=1e-6)
        self.assertAlmostEqual(bb.zmax, zs, delta=1e-6)
        for a, b in ((lb.xmin, bb.xmin), (lb.xmax, bb.xmax), (lb.ymin, bb.ymin), (lb.ymax, bb.ymax)):
            self.assertAlmostEqual(a, b, delta=1e-6, msg="the lid's outline is not the base's")
        # The base's outer rim, 2.4 mm in from its outside, and its lugs, lifted across the split, are
        # all lid: nowhere does the base's top stand open to the outside. Only the lid screws' holes
        # differ, the base's 3.4 mm and the inserts' 4.0 mm. The face leans back from the front edge,
        # so the lift's first 0.1 mm there is left out. (Inside, the left wall's extra thickness under
        # the lid's 2.4 mm wall is open to the case, not to the outside.)
        w = self.w
        rim = self.base.intersect(box(-1000, -1000, zs - 0.1, 1000, 1000, zs)).translate(cq.Vector(0, 0, 0.1))
        rim = rim.cut(box(w.x0 + d.WALL, self.face.y0 + 0.1, zs - 1, w.x1 - d.WALL, w.outer_y - d.WALL, zs + 1))
        rim = rim.cut(box(-1000, -1000, zs - 1, 1000, self.face.y0 + 0.1, zs + 1))
        for sc in lid_screws(self.w, seat(self.board)):
            rim = rim.cut(z_cylinder(sc.x, sc.y, d.INSERT_HOLE_DIAMETER / 2, zs - 1, zs + 1))
        self.assertGreater(rim.Volume(), 10)
        self.assertLess(rim.cut(self.lid).Volume(), 1e-3, "a gap at the split")

    def test_the_jack_half_holes_make_full_circles_with_the_base_that_clear_the_noses(self):
        r = jack_hole_radius()
        both = self.base.fuse(self.lid)
        y0, y1 = self.w.inner_y, self.w.outer_y
        for jack in self.board.jacks.values():
            with self.subTest(jack=jack.label):
                barrel = y_cylinder(jack.axis_x, p.JACK_AXIS_Z, p.JACK_NOSE_DIAMETER / 2,
                                    jack.nose_tip_y - p.JACK_NOSE_LENGTH, y1 + 20)
                self.assertClear(self.lid, barrel, "the barrel meets the lid")
                self.assertClear(both, y_cylinder(jack.axis_x, p.JACK_AXIS_Z, r - EPS, y0 - 1, y1 + 1),
                                 "the hole doesn't clear the nose by the clearance")
                ring = y_cylinder(jack.axis_x, p.JACK_AXIS_Z, r + 1.0, y0, y1).cut(
                    y_cylinder(jack.axis_x, p.JACK_AXIS_Z, r + EPS, y0 - 1, y1 + 1))
                self.assertSolid(both, ring, "the two halves don't make a full circle")
        self.assertAlmostEqual(r - p.JACK_NOSE_DIAMETER / 2, d.CLEARANCE, delta=1e-9)

    def test_the_display_face_leans_back_40_degrees_from_vertical(self):
        self.assertEqual(d.DISPLAY_TILT_DEGREES, 40.0)
        tilt = math.radians(d.DISPLAY_TILT_DEGREES)
        want = cq.Vector(0, -math.cos(tilt), math.sin(tilt))
        sloped = [f for f in self.lid.Faces() if f.geomType() == "PLANE" and (f.normalAt() - want).Length < 1e-6]
        self.assertGreater(sum(f.Area() for f in sloped), 5000, "no face leaning back 40 degrees")

    def test_the_top_is_whole_flat_and_a_fifth_of_the_footprint(self):
        f, top = self.face, self.face.top_z
        self.assertSolid(self.lid, box(self.w.x0, f.top_y + 0.5, top - d.TOP, self.w.x1, self.w.outer_y, top),
                         "an opening in the top")
        self.assertGreater((self.w.outer_y - f.top_y) / (self.w.outer_y - f.y0), 0.2)

    def test_four_bosses_take_m3_inserts_over_the_bases_lid_screws(self):
        zs = p.JACK_AXIS_Z
        r = d.INSERT_HOLE_DIAMETER / 2
        reach = p.LID_SCREW_LENGTH - d.LID_SCREW_WEB  # into the lid, past the split
        self.assertGreaterEqual(d.INSERT_HOLE_DEPTH, reach)
        self.assertGreaterEqual(reach, p.M3_INSERT_LENGTH)
        for i, sc in enumerate(lid_screws(self.w, seat(self.board))):
            with self.subTest(screw=i):
                self.assertClear(self.lid, z_cylinder(sc.x, sc.y, r - EPS, zs, zs + d.INSERT_HOLE_DEPTH - EPS),
                                 "no hole for the insert")
                self.assertSolid(self.lid, z_cylinder(sc.x, sc.y, r + d.LID_INSERT_WALL - EPS, zs,
                                                       zs + d.INSERT_HOLE_DEPTH).cut(
                    z_cylinder(sc.x, sc.y, r + EPS, zs - 1, zs + 10)), "no boss round the insert")

    def test_nothing_stands_out_of_the_display_face(self):
        # The front lid-screw bosses merge into the face and stop at its outer surface.
        self.assertClear(self.lid, self.face_box(-1000, -1000, EPS, 1000, 1000, 1000), "the lid stands out of the face")

    def test_printed_top_down_no_face_overhangs_past_45_degrees(self):
        printed = on_the_bed(lid(self.board), TURN_ABOUT_Y["lid"]).val()
        bed = printed.BoundingBox().zmin
        limit = -math.sin(math.radians(d.MAX_OVERHANG_DEGREES)) - 1e-6
        for face in printed.Faces():
            if face.Area() < math.pi * TIP ** 2 + 1e-3:  # a boss cone's flat tip: the nozzle bridges it
                continue
            n = face.normalAt()
            if n.z < limit:
                self.assertAlmostEqual(face.BoundingBox().zmax, bed, delta=1e-6,
                                       msg=f"a face {math.degrees(math.acos(-n.z)):.0f} degrees from straight down, "
                                           f"{face.Area():.1f} mm^2 at z {face.Center().z:.1f}, needs supports")

    def test_the_opening_and_rebate_are_sized_for_the_largest_profile(self):
        ow, oh = self.lay.opening
        cu, cv = self.lay.plate_centre
        for pr in PROFILES.values():
            with self.subTest(profile=pr.name):
                u0, v0, u1, v1 = on_face(pr, pr.viewing_area, self.board)
                self.assertGreaterEqual(u0, cu - ow / 2)
                self.assertLessEqual(u1, cu + ow / 2)
                self.assertGreaterEqual(v0, cv - oh / 2)
                self.assertLessEqual(v1, cv + oh / 2)
                self.assertGreaterEqual(self.lay.plate_size[0], pr.board[0])
                self.assertGreaterEqual(self.lay.plate_size[1], pr.board[1] + 2 * d.PLATE_SCREW_BAND)
        # The opening goes through the skin; round it, the skin is whole in front of the rebate.
        t = self.lay.face_thickness
        self.assertClear(self.lid, self.face_box(cu - ow / 2 + EPS, cv - oh / 2 + EPS, -t - 1,
                                                 cu + ow / 2 - EPS, cv + oh / 2 - EPS, 1), "the opening is blocked")
        self.assertSolid(self.lid, self.face_box(cu - ow / 2 - 3, cv + oh / 2 + 0.5, -d.FACE_SKIN + 0.01,
                                                 cu + ow / 2 + 3, cv + oh / 2 + 3, -0.01), "no skin above the opening")


class ProfileTest(unittest.TestCase):
    def test_the_lcd_profile_uses_534s_numbers(self):
        lcd = LCD_2004
        self.assertEqual(lcd.board, (98.0, 60.0))
        self.assertEqual(lcd.hole_diameter, 3.0)
        xs = sorted({x for x, _ in lcd.holes})
        ys = sorted({y for _, y in lcd.holes})
        self.assertEqual(len(lcd.holes), 4)
        self.assertAlmostEqual(xs[1] - xs[0], 93.0)
        self.assertAlmostEqual(ys[1] - ys[0], 55.0)
        for b, size in ((lcd.viewing_area, (76.0, 26.0)), (lcd.active_area, (70.4, 20.8)), (lcd.bezel, (97.0, 39.5))):
            self.assertAlmostEqual(b[2] - b[0], size[0])
            self.assertAlmostEqual(b[3] - b[1], size[1])
        self.assertAlmostEqual(lcd.board_thickness + lcd.front_height + lcd.rear_depth, 14.0)
        self.assertAlmostEqual(lcd.depth, 12.0)
        self.assertEqual(lcd.header, "J8")
        self.assertIn("TC2004A-01", lcd.title)
        self.assertIn("PCF8574", lcd.title)

    def test_the_oled_profile_uses_the_waveshare_25742_drawing(self):
        o = OLED_242_DRAWN
        self.assertEqual(o.board, (61.5, 39.5))
        self.assertEqual(o.corner_radius, 1.25)
        self.assertEqual(sorted(o.holes), [(3.0, 3.5), (3.0, 36.0), (58.5, 3.5), (58.5, 36.0)])
        self.assertEqual(o.hole_diameter, 2.5)
        # The drawing measures the active area from the panel's top-left corner, 2.75 / 2.08 in.
        px0, py0, _, _ = o.bezel
        self.assertEqual((o.bezel[2] - px0, o.bezel[3] - py0), (60.5, 37.0))
        x0, y0, x1, y1 = o.active_area
        self.assertAlmostEqual(x1 - x0, 55.01)
        self.assertAlmostEqual(y1 - y0, 27.49)
        self.assertAlmostEqual(x0 - px0, 2.75)
        self.assertAlmostEqual(y0 - py0, 2.08)
        self.assertAlmostEqual(o.front_height + o.board_thickness + o.depth, 8.6)
        self.assertEqual(o.header, "J8")
        self.assertIn("SDA and SCL crossed", o.cable)

    def test_the_oled_mounts_upside_down_with_its_plug_toward_j8(self):
        drawn, o = OLED_242_DRAWN, OLED_242
        w, h = o.board
        self.assertEqual(sorted(o.holes), sorted(drawn.holes))  # the pattern is symmetric
        self.assertEqual(o.active_area, (w - drawn.active_area[2], h - drawn.active_area[3],
                                         w - drawn.active_area[0], h - drawn.active_area[1]))
        self.assertLess(o.plug[0][0], 0.0, "the plug isn't past the board's left edge")
        self.assertGreater(drawn.plug[0][2], w)
        self.assertIn("upside down", o.title)

    def test_the_iic_oled_profile_uses_the_owners_measurements(self):
        o = OLED_242_IIC
        self.assertEqual(o.board, (70.0, 48.0))
        xs = sorted({x for x, _ in o.holes})
        ys = sorted({y for _, y in o.holes})
        self.assertEqual(len(o.holes), 4)
        self.assertAlmostEqual(xs[1] - xs[0], 63.0)
        self.assertAlmostEqual(ys[1] - ys[0], 43.0)
        self.assertAlmostEqual(xs[0], 70.0 - xs[1])  # centred on the board
        self.assertAlmostEqual(ys[0], 48.0 - ys[1])
        self.assertAlmostEqual(o.bezel[2] - o.bezel[0], 62.3)
        self.assertAlmostEqual(o.bezel[3] - o.bezel[1], 39.0)
        self.assertAlmostEqual(o.active_area[2] - o.active_area[0], 57.6)
        self.assertAlmostEqual(o.active_area[3] - o.active_area[1], 30.0)
        self.assertEqual(o.header, "J8")
        self.assertIn("VDD to VCC", o.cable)
        self.assertFalse(o.confirmed)
        # Mounted the right way up: its header is on the left edge, its plug past it toward J8.
        self.assertLess(o.plug[0][0], 0.0, "the plug isn't past the board's left edge")
        self.assertNotIn("upside down", o.title)

    def test_the_iic_oled_window_shows_the_active_area_with_the_glass_1_mm_off_centre(self):
        o = OLED_242_IIC
        x0, y0, x1, y1 = o.active_area
        for dx in (-1.0, 0.0, 1.0):
            for dy in (-1.0, 0.0, 1.0):
                with self.subTest(dx=dx, dy=dy):
                    self.assertLessEqual(o.viewing_area[0], x0 + dx)
                    self.assertLessEqual(o.viewing_area[1], y0 + dy)
                    self.assertGreaterEqual(o.viewing_area[2], x1 + dx)
                    self.assertGreaterEqual(o.viewing_area[3], y1 + dy)
        # The window stays inside the glass, so the plate's back still lies on it all round.
        self.assertLess(o.bezel[0], o.viewing_area[0])
        self.assertLess(o.bezel[1], o.viewing_area[1])
        self.assertGreater(o.bezel[2], o.viewing_area[2])
        self.assertGreater(o.bezel[3], o.viewing_area[3])

    def test_the_iic_oled_clips_because_a_screw_post_round_its_holes_would_stand_on_its_glass(self):
        # A screwed display's post (DISPLAY_POST_DIAMETER) stands in front of the board round each
        # hole; here it would overlap the glass, and with the glass 1 mm off centre the hole would too.
        o = OLED_242_IIC
        self.assertEqual(o.mount, "clips")
        gx0, gy0, gx1, gy1 = o.bezel
        r_post = d.DISPLAY_POST_DIAMETER / 2
        r_hole = o.hole_diameter / 2

        def under_glass(x, y, r, shift):
            return x + r > gx0 - shift and x - r < gx1 + shift and y + r > gy0 - shift and y - r < gy1 + shift

        self.assertTrue(any(under_glass(x, y, r_post, 0.0) for x, y in o.holes))
        self.assertTrue(any(under_glass(x, y, r_hole, 1.0) for x, y in o.holes))

    def test_the_eink_profile_uses_waveshares_wiki(self):
        e = EINK_213
        self.assertEqual(e.board, (65.0, 30.2))
        self.assertAlmostEqual(e.bezel[2] - e.bezel[0], 59.2)
        self.assertAlmostEqual(e.bezel[3] - e.bezel[1], 29.2)
        self.assertAlmostEqual(e.active_area[2] - e.active_area[0], 48.55)
        self.assertAlmostEqual(e.active_area[3] - e.active_area[1], 23.71)
        xs = sorted({x for x, _ in e.holes})
        ys = sorted({y for _, y in e.holes})
        self.assertEqual(len(e.holes), 4)
        self.assertAlmostEqual(xs[1] - xs[0], 58.0)  # the Pi Zero pattern, assumed
        self.assertAlmostEqual(ys[1] - ys[0], 23.0)
        self.assertEqual(e.hole_diameter, 2.5)
        # Its deepest part is the 40-pin socket on its back.
        self.assertGreaterEqual(e.depth, p.FEMALE_HEADER_HEIGHT)
        self.assertEqual(e.header, "J9")
        self.assertIn("by label", e.cable)

    def test_only_the_lcds_numbers_are_confirmed_until_a_test_print(self):
        self.assertTrue(LCD_2004.confirmed)
        self.assertFalse(OLED_242.confirmed)
        self.assertFalse(EINK_213.confirmed)
        self.assertFalse(OLED_242_IIC.confirmed)
        self.assertEqual(set(PROFILES), {"lcd-2004", "oled-242", "oled-242-iic", "eink-213"})

    def test_the_build_writes_a_plate_for_every_profile_and_a_clip_where_it_clips(self):
        for name, pr in PROFILES.items():
            self.assertIn(f"plate-{name}", PARTS)
            self.assertEqual(f"clip-{name}" in PARTS, pr.mount == "clips")
        self.assertEqual(LCD_2004.mount, "screws")
        self.assertEqual(OLED_242.mount, "clips")
        self.assertEqual(EINK_213.mount, "clips")
        self.assertEqual(OLED_242_IIC.mount, "clips")
        self.assertIn("plate-oled-242-iic", PARTS)
        self.assertIn("clip-oled-242-iic", PARTS)
        self.assertIn("lid", PARTS)
        self.assertLessEqual(set(TURN_ABOUT_X) | set(TURN_ABOUT_Y), set(PARTS), "a turn for a part not built")

    def test_a_clipped_displays_four_clips_are_alike_so_the_one_printed_fits_every_post(self):
        def shapes(pr):
            # Each clip's length and width, and its post's distance in from the clip's outer end.
            out = set()
            for (x0, y0, x1, y1), (px, py) in zip(clip_boxes(pr), clip_posts(pr), strict=True):
                out.add((round(x1 - x0, 6), round(y1 - y0, 6), round(min(px - x0, x1 - px), 6),
                         round(py - (y0 + y1) / 2, 6)))
            return out

        for pr in PROFILES.values():
            if pr.mount == "clips":
                self.assertEqual(len(shapes(pr)), 1, f"{pr.name}'s clips differ: {shapes(pr)}")
        # The check fails when one hole sits further in from its edge than the others.
        (x, y), *rest = OLED_242.holes
        uneven = replace(OLED_242, holes=((x + 1.0 if x < OLED_242.board[0] / 2 else x - 1.0, y), *rest))
        self.assertGreater(len(shapes(uneven)), 1)


class PlateTest(LidCase):
    """Run for every display profile."""

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.plates = {name: plate(pr, cls.board).val() for name, pr in PROFILES.items()}
        cls.stack = stack(cls.board)

    def each(self):
        for name, pr in PROFILES.items():
            with self.subTest(profile=name):
                yield pr, self.plates[name]

    def test_each_plate_is_one_valid_solid_seated_in_the_rebate(self):
        t = self.lay.face_thickness
        cu, _ = self.lay.plate_centre
        pw, ph = self.lay.plate_size
        v0 = self.lay.plate_v0
        for _pr, pl in self.each():
            self.assertTrue(pl.isValid())
            self.assertEqual(len(pl.Solids()), 1)
            self.assertClear(self.lid, pl, "the plate meets the lid")
            # The plate's front lies on the rebate's floor, the skin, and its back on the face's inside.
            rim = self.face_box(cu - pw / 2 + 0.1, v0 + 0.1, -t + 0.01, cu + pw / 2 - 0.1, v0 + 1.5,
                                 -d.FACE_SKIN - 0.01)
            self.assertSolid(pl, rim, "the plate doesn't fill the rebate")
            self.assertSolid(self.lid, self.face_box(cu - pw / 2, v0, -d.FACE_SKIN + 0.01, cu + pw / 2, v0 + 1,
                                                     -d.FACE_SKIN + 0.5), "nothing in front of the plate")
            self.assertLess(pl.BoundingBox().zmax, self.face.top_z)
            self.assertAlmostEqual(v0 + ph + d.CLEARANCE + d.PLATE_REBATE_TOP_MARGIN, self.face.length, delta=1e-6)

    def test_the_window_covers_the_whole_active_area(self):
        for pr, pl in self.each():
            u0, v0, u1, v1 = on_face(pr, pr.active_area, self.board)
            self.assertClear(pl, self.face_box(u0, v0, -50, u1, v1, 1), "the plate hides part of the active area")
            self.assertClear(self.lid, self.face_box(u0, v0, -self.lay.face_thickness, u1, v1, 1),
                             "the lid hides part of the active area")
            # And no more than the viewing area: the plate frames the glass.
            wu0, wv0, wu1, wv1 = on_face(pr, pr.viewing_area, self.board)
            self.assertSolid(pl, self.face_box(wu0 - 1.0, wv0 - 1.0, -self.lay.face_thickness + 0.01,
                                               wu0 - 0.1, wv1 + 1.0, -d.FACE_SKIN - 0.01), "the window is too wide")

    def test_the_plate_meets_its_display_only_where_they_touch(self):
        # Posts through a panel that covers the board's holes would overlap it here.
        for pr, pl in self.each():
            for name, part in display_module(pr, self.board, -EPS).items():
                self.assertClear(pl, part, f"the plate overlaps the display's {name}")

    def test_a_screwed_displays_holes_line_up_with_the_plates(self):
        nf = -self.lay.face_thickness - 1
        for pr, pl in self.each():
            if pr.mount != "screws":
                continue
            r = p.M25_CLEARANCE_DIAMETER / 2
            for u, v in display_holes(pr, self.board):
                self.assertClear(pl, self.face_cylinder(u, v, r - EPS, -50, 1), "an M2.5 screw can't pass")
                self.assertSolid(pl, self.face_cylinder(u, v, d.DISPLAY_POST_DIAMETER / 2 - 0.1, nf - 1, nf).cut(
                    self.face_cylinder(u, v, r + 0.1, -60, 2)), "no post round the hole")
            self.assertLessEqual(pr.hole_diameter, p.M25_CLEARANCE_DIAMETER + 0.2)

    def test_a_clipped_display_is_held_by_four_clips_on_posts_beside_its_board(self):
        t = self.lay.face_thickness
        for pr, pl in self.each():
            if pr.mount != "clips":
                continue
            nb = board_back_n(self.lay, pr)
            module = display_module(pr, self.board)
            posts = clip_posts(pr)
            self.assertEqual(len(posts), 4)
            for i, (x, y) in enumerate(posts):
                (u, v), = display_holes_at(pr, [(x, y)], self.board)
                # The post stands from the plate's back to the board's back, beside the board.
                ring = self.face_cylinder(u, v, d.DISPLAY_POST_DIAMETER / 2 - 0.1, nb + EPS, -t - EPS).cut(
                    self.face_cylinder(u, v, d.CLIP_PILOT_DIAMETER / 2 + 0.1, -60, 2))
                self.assertSolid(pl, ring, "no post beside the board")
                # Its pilot hole takes the screw's whole reach past the clip.
                tip = nb + p.CLIP_SCREW_LENGTH - d.CLIP_THICKNESS
                self.assertClear(pl, self.face_cylinder(u, v, d.CLIP_PILOT_DIAMETER / 2 - EPS, nb - 1, tip),
                                 "the clip screw's pilot hole is short or blocked")
                self.assertGreater(d.CLIP_PILOT_DIAMETER, p.M25_CORE_DIAMETER)
                self.assertLess(d.CLIP_PILOT_DIAMETER, 2.5)
                # The plate's front stays whole in front of the hole.
                self.assertSolid(pl, self.face_cylinder(u, v, 1.0, -d.FACE_SKIN - 0.5, -d.FACE_SKIN - EPS),
                                 "the pilot hole breaks through the plate's front")
                c = clip(pr, i, self.board).val()
                self.assertTrue(c.isValid())
                self.assertClear(c, self.face_cylinder(u, v, p.M25_CLEARANCE_DIAMETER / 2 - EPS, nb - 5, nb + 1),
                                 "the clip's hole doesn't line up with its post")
                self.assertClear(c, pl, "the clip overlaps the plate")
                for name, part in module.items():
                    if not name.startswith("clip"):
                        self.assertClear(c, part, f"the clip overlaps the display's {name}")
                # It lies on the board's back over the corner, round the board's own hole.
                hx, hy = pr.holes[i]
                (hu, hv), = display_holes_at(pr, [(hx, hy)], self.board)
                self.assertGreater(c.intersect(self.face_cylinder(hu, hv, 2.0, nb - 1, nb)).Volume(), 1.0,
                                   "the clip doesn't hold the board's corner")

    def test_four_m3_screws_hold_the_plate_into_the_lids_inserts(self):
        t = self.lay.face_thickness
        screws = plate_screws(self.lay)
        self.assertEqual(len(screws), 4)
        self.assertGreaterEqual(p.PLATE_SCREW_LENGTH - d.PLATE_THICKNESS, p.M3_INSERT_LENGTH - 1.0)
        self.assertGreaterEqual(d.FACE_INSERT_HOLE_DEPTH, p.PLATE_SCREW_LENGTH - d.PLATE_THICKNESS)
        self.assertGreaterEqual(d.FACE_INSERT_HOLE_DEPTH, p.M3_INSERT_LENGTH)
        hole_end = -d.FACE_SKIN + d.FACE_INSERT_HOLE_DEPTH
        for pr, pl in self.each():
            for u, v in screws:
                shank = self.face_cylinder(u, v, p.M3_CLEARANCE_DIAMETER / 2 - EPS, -t - 5,
                                           -t + p.PLATE_SCREW_LENGTH)
                self.assertClear(pl, shank, "the plate's screw hole is blocked")
                self.assertClear(self.lid, shank, "the insert's hole is blocked")
                insert = self.face_cylinder(u, v, d.INSERT_HOLE_DIAMETER / 2 - EPS, -d.FACE_SKIN,
                                            -d.FACE_SKIN + p.M3_INSERT_LENGTH)
                self.assertClear(self.lid, insert, "no hole for the insert")
                self.assertSolid(self.lid, self.face_cylinder(u, v, d.INSERT_HOLE_DIAMETER / 2 + 1.0, -d.FACE_SKIN,
                                                              hole_end).cut(
                    self.face_cylinder(u, v, d.INSERT_HOLE_DIAMETER / 2 + EPS, -50, 50)), "no boss round the insert")
                # The skin in front of the hole is whole, three perimeters and more, so a hot insert
                # pressed in doesn't bulge the display face.
                self.assertGreaterEqual(-hole_end, 3 * 0.4)
                self.assertSolid(self.lid, self.face_cylinder(u, v, d.INSERT_HOLE_DIAMETER / 2 + 1.0, hole_end + EPS,
                                                              -EPS), "the insert's hole thins the display face")
                # The screw's head, inside on the plate's back, clears the display.
                head = self.face_cylinder(u, v, p.M3_HEAD_DIAMETER / 2, -t - 3.0, -t)
                for name, part in display_module(pr, self.board).items():
                    self.assertClear(part, head, f"the screw head meets the display's {name}")

    def test_the_display_overlaps_neither_the_stack_nor_the_lid_nor_the_base(self):
        for pr, _pl in self.each():
            for name, part in display_module(pr, self.board, d.CLEARANCE - EPS).items():
                self.assertClear(self.lid, part, f"the display's {name} meets the lid")
                self.assertClear(self.base, part, f"the display's {name} meets the base")
                for other, solid in self.stack.items():
                    self.assertClear(solid, part, f"the display's {name} meets the {other}")

    def test_the_stack_overlaps_the_lid_by_zero_volume_with_the_clearance_applied(self):
        for name, part in stack(self.board, d.CLEARANCE - EPS).items():
            with self.subTest(part=name):
                self.assertClear(self.lid, part, "meets the lid")

    def test_a_cable_path_from_the_displays_connector_to_its_header_is_clear(self):
        r = d.CABLE_DIAMETER / 2
        for pr, pl in self.each():
            x0, y0, x1, y1 = self.board.parts[pr.header].fab
            plug_top = p.HAT_TOP_Z + p.PIN_HEADER_PLASTIC_HEIGHT + p.DUPONT_HOUSING_LENGTH
            start = cable_exit(pr, self.board)
            end = cq.Vector((x0 + x1) / 2, (y0 + y1) / 2, plug_top + r)
            # Away from its two ends, where it meets its plugs, the cable meets nothing.
            a = start + (end - start).normalized() * 1.0
            b = end - (end - start).normalized() * 1.0
            path = between(a, b, r + d.CLEARANCE)
            self.assertClear(self.lid, path, "the cable path meets the lid")
            self.assertClear(self.base, path, "the cable path meets the base")
            self.assertClear(pl, path, "the cable path meets the plate")
            for name, part in display_module(pr, self.board).items():
                if name != "plug":
                    self.assertClear(part, path, f"the cable path meets the display's {name}")
            for name, part in self.stack.items():
                self.assertClear(part, path, f"the cable path meets the {name}")
            self.assertLess((end - start).Length, 100 - 20, "a 10 cm cable doesn't reach")


if __name__ == "__main__":
    unittest.main()
