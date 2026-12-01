"""The case reads the HAT's board file into the HAT board frame (#534, #535)."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from case import parts as p  # noqa: E402
from case.board import BOARD_FILE, read_board  # noqa: E402

TOL = 0.01


class BoardFrameTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.board = read_board()

    def test_origin_is_the_outlines_top_left_corner_and_the_outline_is_the_hat(self):
        self.assertAlmostEqual(self.board.width, 65.0, delta=TOL)
        self.assertAlmostEqual(self.board.height, p.PI_WIDTH + 0.5, delta=TOL)

    def test_holes_h1_to_h4_on_the_pi4_pattern(self):
        self.assertEqual(self.board.holes, {"H1": (3.5, 3.5), "H2": (61.5, 3.5),
                                            "H3": (3.5, 52.5), "H4": (61.5, 52.5)})

    def test_five_jacks_along_the_jack_edge_with_their_noses_past_it(self):
        jacks = self.board.jacks
        self.assertEqual([j.label for j in jacks.values()], ["SMOKER", "FOOD 1", "FOOD 2", "FOOD 3", "FOOD 4"])
        for jack, x in zip(jacks.values(), (12.5, 22.5, 32.5, 42.5, 52.5), strict=True):
            with self.subTest(jack=jack.ref):
                self.assertAlmostEqual(jack.axis_x, x, delta=TOL)
                # The board's Fab drawing of the nose agrees with the datasheet numbers in case.parts.
                self.assertAlmostEqual(jack.nose_width, p.JACK_NOSE_DIAMETER, delta=TOL)
                self.assertAlmostEqual(jack.nose_tip_y - self.board.height, p.JACK_NOSE_PAST_HAT_EDGE, delta=TOL)

    def test_button_led_and_display_headers(self):
        parts = self.board.parts
        # The jacks' and the GPIO header's footprints too: the stack model (case.stack) boxes their bodies.
        self.assertEqual(sorted(parts), ["D6", "J1", "J2", "J3", "J4", "J5", "J6", "J8", "J9", "SW1"])
        self.assertEqual(parts["J1"].value, "Pi4_GPIO_2x20")
        sw1 = parts["SW1"].fab
        self.assertAlmostEqual(sw1[0], p.BUTTON_TIP_INSIDE_LEFT_EDGE, delta=TOL, msg="plunger tip")
        self.assertAlmostEqual((sw1[1] + sw1[3]) / 2, 20.0, delta=TOL, msg="plunger axis y")
        self.assertLess(parts["D6"].x, 10.0, "D6 on the left edge")
        self.assertLess(parts["J8"].x, 10.0, "J8 on the left edge")
        self.assertGreater(parts["J9"].x, 55.0, "J9 on the right edge")

    def test_the_stack_puts_the_jack_axis_at_the_split_height(self):
        # The HAT's thickness in case.parts is the board file's own.
        self.assertAlmostEqual(self.board.thickness, p.HAT_THICKNESS, delta=TOL)
        self.assertAlmostEqual(p.HAT_TOP_Z, 12.6, delta=TOL)
        self.assertAlmostEqual(p.JACK_AXIS_Z, 19.6, delta=TOL)

    def test_a_moved_jack_moves_with_the_board_file(self):
        text = BOARD_FILE.read_text().replace("(at 113.4 115.18 180)", "(at 114.4 115.18 180)", 1)
        with tempfile.TemporaryDirectory() as tmp:
            moved = Path(tmp) / "moved.kicad_pcb"
            moved.write_text(text)
            self.assertAlmostEqual(read_board(moved).jacks["J2"].axis_x, 13.5, delta=TOL)


if __name__ == "__main__":
    unittest.main()
