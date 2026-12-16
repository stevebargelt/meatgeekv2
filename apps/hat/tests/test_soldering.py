"""SOLDERING.md, the bench guide, matches the board (#990).

It reads kicad/meatgeek-hat.kicad_pcb and SOLDERING.md, so it fails when the board gains, loses or renames
a hand-soldered part the guide does not follow, or when the guide names a part or a GND pin the board
does not have. Five conventions in the guide carry the checks:

- each hand-soldered part has a heading `### Step <n>: <reference>, ...`, one part per step;
- a step for a part on the underside has UNDERSIDE in its heading and `**<ref> GOES ON THE UNDERSIDE.**`;
  every other step says `Side: top.` or `on the top`;
- the solid GND pins are written `J1's GND pins: 6, 9, ... and 39` and `J9's GND pin: 2`;
- the no-solder short check names J1's pins as `pin 1 (3V3)`, `pin 2 (5V)` and `pin 6 (GND)`;
- the short check is done in Ω over three pairs (`pin 2 (5V) to pin 6 (GND)`, ...), the beep is one
  `Alternative` line, and its expected readings (`only J1 and JP1`, `never both`, `2.1 kΩ`) hold on the board.
"""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE / "tests"))

from hat.sexpr import child, children, value  # noqa: E402
from test_board import BOARD, Board  # noqa: E402

GUIDE = HERE / "SOLDERING.md"
README = HERE / "README.md"

# Reference prefixes the guide could name a part by besides the board's own (TP1, L1, Y1, ...), so a
# made-up part with a prefix the board does not use is caught too.
OTHER_PREFIXES = {"BT", "F", "FB", "K", "L", "LED", "LS", "TP", "Y"}
STEP = re.compile(r"^### Step (\d+): ([A-Z]+\d+)\b(.*)$", re.MULTILINE)
GND_PINS = re.compile(r"\b(J1|J9)'s GND pins?: ([0-9, and]+)")


def _attrs(fp) -> list[str]:
    return list(child(fp, "attr") or [])[1:]


def hand_soldered(parts) -> set[str]:
    """The through-hole parts: JLCPCB places only surface-mount parts, so the builder solders these.
    The mounting holes (board_only) have nothing to solder; a not-populated part is not fitted."""
    return {ref for ref, fp in parts.items()
            if "through_hole" in _attrs(fp) and "board_only" not in _attrs(fp) and "dnp" not in _attrs(fp)}


def ref_pattern(parts) -> re.Pattern:
    """A reference designator with any prefix the board uses, or one of OTHER_PREFIXES."""
    prefixes = {re.match(r"[A-Z]+", ref).group() for ref in parts} | OTHER_PREFIXES
    alternatives = "|".join(sorted(prefixes, key=len, reverse=True))
    return re.compile(rf"\b(?:{alternatives})\d+\b")


def step_sections(guide: str) -> dict[str, str]:
    """reference -> the text of its step, from its heading to the next heading of level 3 or above."""
    out = {}
    for m in STEP.finditer(guide):
        end = re.search(r"^#{1,3} ", guide[m.end():], re.MULTILINE)
        body = guide[m.start(): m.end() + end.start()] if end else guide[m.start():]
        out[m.group(2)] = " ".join(body.split())
    return out


def _numbers(text: str) -> set[str]:
    return set(re.findall(r"\d+", text))


class SolderingGuideTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.board = Board(BOARD)
        cls.parts = cls.board.footprints
        cls.ref = ref_pattern(cls.parts)
        cls.guide = GUIDE.read_text()

    def nets(self, ref) -> dict[str, str | None]:
        return {n: net for n, (_x, _y, net) in self.board.pads(self.parts[ref]).items()}

    def test_every_hand_soldered_part_has_its_own_step(self):
        steps = [m.group(2) for m in STEP.finditer(self.guide)]
        want = hand_soldered(self.parts)
        self.assertEqual(want, {"J1", "J2", "J3", "J4", "J5", "J6", "J7", "J8", "J9", "JP1", "SW1"},
                         "the board's hand-soldered parts changed: give each new one a step in SOLDERING.md")
        self.assertEqual(set(steps), want, "the parts SOLDERING.md has a step for")
        self.assertEqual(len(steps), len(set(steps)), f"a part with two steps: {steps}")

    def test_each_step_heading_names_one_part(self):
        for m in STEP.finditer(self.guide):
            with self.subTest(step=m.group(1)):
                self.assertEqual(self.ref.findall(m.group(3)), [], f"step {m.group(1)} names a second part")

    def test_steps_are_numbered_in_order(self):
        numbers = [int(m.group(1)) for m in STEP.finditer(self.guide)]
        self.assertEqual(numbers, list(range(1, len(numbers) + 1)))

    def test_the_guide_names_no_part_the_board_lacks(self):
        named = set(self.ref.findall(self.guide))
        self.assertTrue(named, "the guide names no part")
        self.assertEqual(named - set(self.parts), set(), "parts SOLDERING.md names that are not on the board")

    def test_the_solid_gnd_pins_match_the_board(self):
        # #457: J1's and J9's GND pins join the pour solid, so they need a hotter iron. The guide
        # names them; the board says which they are.
        found = {}
        for m in GND_PINS.finditer(self.guide):
            found.setdefault(m.group(1), []).append(_numbers(m.group(2)))
        for ref in ("J1", "J9"):
            with self.subTest(ref=ref):
                fp = self.parts[ref]
                gnd = {n for n, net in self.nets(ref).items() if net == "GND"}
                solid = {pad[1] for pad in children(fp, "pad") if value(pad, "zone_connect") == "2"}
                self.assertEqual(solid, gnd, f"{ref}: every GND pin joins solid")
                self.assertIn(ref, found, f"SOLDERING.md has no \"{ref}'s GND pin(s): ...\" line")
                for listed in found[ref]:
                    self.assertEqual(listed, gnd, f"{ref}'s GND pins in SOLDERING.md")

    def test_the_short_check_names_j1s_supply_pins(self):
        nets = self.nets("J1")
        for pin, net, label in (("1", "+3V3", "3V3"), ("2", "+5V", "5V"), ("6", "GND", "GND")):
            with self.subTest(pin=pin):
                self.assertEqual(nets[pin], net)
                self.assertIn(f"pin {pin} ({label})", self.guide)

    def short_check(self) -> str:
        m = re.search(r"^### The no-solder short check\n(.*?)^### ", self.guide, re.MULTILINE | re.DOTALL)
        self.assertIsNotNone(m, "SOLDERING.md has no \"### The no-solder short check\" section")
        return " ".join(m.group(1).split())

    def test_the_short_check_needs_only_a_resistance_meter(self):
        # #996: the owner's meter has no continuity beep. The check is done in Ω, over three pairs
        # (5V to 3V3 is the one that puts 5V into U1's rail); the beep is a one-line alternative.
        text = self.short_check()
        self.assertIn("Set the meter to Ω", text)
        for pair in ("pin 2 (5V) to pin 6 (GND)", "pin 1 (3V3) to pin 6 (GND)", "pin 2 (5V) to pin 1 (3V3)"):
            with self.subTest(pair=pair):
                self.assertIn(pair, text)
        paragraphs = [p for p in re.split(r" (?=- \[ \] |\*\*)|(?<=\.) (?=[A-Z])", text) if "beep" in p]
        self.assertEqual(len(paragraphs), 1, f"the beep is one alternative line, not a step: {paragraphs}")
        self.assertTrue(paragraphs[0].startswith("Alternative"), paragraphs[0])

    def fitted_on(self, net: str) -> set[str]:
        return {ref for ref, fp in self.parts.items()
                if "dnp" not in _attrs(fp) and net in self.nets(ref).values()}

    def test_the_short_checks_expected_readings_follow_from_the_circuit(self):
        # The guide says both 5V pairs read over-range at once, 3V3 to GND climbs to over-range, and a
        # Probe left in a Port reads a steady 2.1 kΩ. That holds while these do.
        self.assertEqual(self.fitted_on("+5V"), {"J1", "JP1"}, "5V reaches only J1 and JP1 (empty, no cap)")
        self.assertIn("only J1 and JP1", self.short_check())
        bridges = {ref for ref in self.fitted_on("+5V") & self.fitted_on("+3V3") if ref != "J1"}
        self.assertEqual(bridges, {"JP1"}, "only JP1 carries both 5V and 3V3")
        # JP1's cap joins the middle pin to one end, so 5V (pin 1) and 3V3 (pin 3) are never joined.
        jp1 = self.nets("JP1")
        self.assertEqual((jp1["1"], jp1["3"]), ("+5V", "+3V3"), "JP1: 5V on pin 1, 3V3 on pin 3")
        self.assertNotIn(jp1["2"], ("+5V", "+3V3"), "JP1's middle pin is its own net")
        self.assertIn("never both", self.short_check())
        # Across 3V3 (and 3V3A after FB1) to GND, nothing but capacitors and U1 directly...
        rails = self.fitted_on("+3V3") | self.fitted_on("+3V3A")
        # J1 is the header under test; J7 and J9 are empty headers, nothing plugged in during the check.
        across = {ref for ref in rails & self.fitted_on("GND") if ref not in ("J1", "J9", "J7")}
        self.assertEqual({re.match(r"[A-Z]+", r).group() for r in across}, {"C", "U"})
        # ...and each Port's 1k divider resistor, whose tip node reaches GND only through the TVS
        # diode (reverse-biased, red probe on 3V3) or a Probe in the jack.
        for ref in sorted(rails):
            if ref.startswith("R"):
                with self.subTest(ref=ref):
                    nets = self.nets(ref)
                    self.assertEqual(nets["1"], "+3V3A")
                    node = nets["2"]
                    self.assertTrue(node.endswith("_NODE"), f"{ref} goes to {node}, not a Port's tip node")
                    to_gnd = {r[0] for r in self.fitted_on(node) & self.fitted_on("GND")}
                    self.assertEqual(to_gnd, {"D", "J"})
        self.assertIn("2.1 kΩ", self.short_check())

    def test_each_step_puts_its_part_on_the_boards_side(self):
        # The board's underside part gets UNDERSIDE in its heading and a bold warning; every other
        # step says the part goes on the top, and never says UNDERSIDE.
        headings = {m.group(2): m.group(3) for m in STEP.finditer(self.guide)}
        for ref, text in step_sections(self.guide).items():
            with self.subTest(ref=ref):
                if value(self.parts[ref], "layer") == "B.Cu":
                    self.assertIn("UNDERSIDE", headings[ref])
                    self.assertIn(f"**{ref} GOES ON THE UNDERSIDE.**", text)
                else:
                    self.assertRegex(text, r"Side: top\.|on the top[,.]")
                    self.assertNotIn("UNDERSIDE", text)

    def test_no_list_is_run_into_a_paragraph(self):
        # Prettier joins a list indented under a checkbox item into that item's paragraph, which prints
        # its commands as one run-on line ("...: - `pinctrl ...` → ... - `pinctrl ...`").
        run_on = [line for line in self.guide.splitlines() if re.search(r"\S - `", line)]
        self.assertEqual(run_on, [], "a list Prettier ran into a paragraph: give it its own lines")

    def test_the_readme_links_the_guide(self):
        self.assertIn("(SOLDERING.md)", README.read_text())


if __name__ == "__main__":
    unittest.main()
