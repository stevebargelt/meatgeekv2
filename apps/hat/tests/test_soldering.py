"""SOLDERING.md, the bench guide, matches the board (#990).

It reads kicad/meatgeek-hat.kicad_pcb and SOLDERING.md, so it fails when the board gains, loses or renames
a hand-soldered part the guide does not follow, or when the guide names a part or a GND pin the board
does not have. Three conventions in the guide carry the checks:

- each hand-soldered part has a heading `### Step <n>: <reference>, ...`, one part per step;
- the solid GND pins are written `J1's GND pins: 6, 9, ... and 39` and `J9's GND pin: 2`;
- the no-solder short check names J1's pins as `pin 1 (3V3)`, `pin 2 (5V)` and `pin 6 (GND)`.
"""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))

from hat.sexpr import child, children, parse, value  # noqa: E402

BOARD = HERE / "kicad" / "meatgeek-hat.kicad_pcb"
GUIDE = HERE / "SOLDERING.md"
README = HERE / "README.md"

# A reference designator of any prefix the board uses (JP before J, SW, FB): the whole guide is searched.
REF = re.compile(r"\b(?:JP|SW|FB|[JURCDQH])\d+\b")
STEP = re.compile(r"^### Step (\d+): ([A-Z]+\d+)\b(.*)$", re.MULTILINE)
GND_PINS = re.compile(r"\b(J1|J9)'s GND pins?: ([0-9, and]+)")


def _attrs(fp) -> list[str]:
    return list(child(fp, "attr") or [])[1:]


def board_parts():
    """reference -> footprint, for every footprint on the board."""
    tree = parse(BOARD.read_text())
    out = {}
    for fp in children(tree, "footprint"):
        props = {p[1]: p[2] for p in children(fp, "property")}
        out[props["Reference"]] = fp
    return out


def hand_soldered(parts) -> set[str]:
    """The through-hole parts: JLCPCB places only surface-mount parts, so the builder solders these.
    The mounting holes (board_only) have nothing to solder; a not-populated part is not fitted."""
    return {ref for ref, fp in parts.items()
            if "through_hole" in _attrs(fp) and "board_only" not in _attrs(fp) and "dnp" not in _attrs(fp)}


def pad_nets(fp) -> dict[str, str | None]:
    out = {}
    for pad in children(fp, "pad"):
        net = child(pad, "net")
        out.setdefault(pad[1], net[-1] if net else None)
    return out


def _numbers(text: str) -> set[str]:
    return set(re.findall(r"\d+", text))


class SolderingGuideTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.parts = board_parts()
        cls.guide = GUIDE.read_text()

    def test_every_hand_soldered_part_has_its_own_step(self):
        steps = [m.group(2) for m in STEP.finditer(self.guide)]
        want = hand_soldered(self.parts)
        self.assertEqual(want, {"J1", "J2", "J3", "J4", "J5", "J6", "J7", "J8", "J9", "JP1", "SW1"},
                         "the board's hand-soldered parts changed: give each new one a step in SOLDERING.md")
        self.assertEqual(set(steps), want, "the parts SOLDERING.md has a step for")
        self.assertEqual(len(steps), len(set(steps)), f"a part with two steps: {steps}")

    def test_each_step_names_one_part(self):
        for m in STEP.finditer(self.guide):
            with self.subTest(step=m.group(1)):
                self.assertEqual(REF.findall(m.group(3)), [], f"step {m.group(1)} names a second part")

    def test_steps_are_numbered_in_order(self):
        numbers = [int(m.group(1)) for m in STEP.finditer(self.guide)]
        self.assertEqual(numbers, list(range(1, len(numbers) + 1)))

    def test_the_guide_names_no_part_the_board_lacks(self):
        named = set(REF.findall(self.guide))
        self.assertTrue(named, "the guide names no part")
        self.assertEqual(named - set(self.parts), set(), "parts SOLDERING.md names that are not on the board")

    def test_the_solid_gnd_pins_match_the_board(self):
        # #457: J1's and J9's GND pins join the pour solid, so they need a hotter iron. The guide
        # names them; the board says which they are.
        found = {}
        for m in GND_PINS.finditer(self.guide):
            found.setdefault(m.group(1), set()).update(_numbers(m.group(2)))
        for ref in ("J1", "J9"):
            with self.subTest(ref=ref):
                fp = self.parts[ref]
                gnd = {n for n, net in pad_nets(fp).items() if net == "GND"}
                solid = {pad[1] for pad in children(fp, "pad") if value(pad, "zone_connect") == "2"}
                self.assertEqual(solid, gnd, f"{ref}: every GND pin joins solid")
                self.assertIn(ref, found, f"SOLDERING.md has no \"{ref}'s GND pin(s): ...\" line")
                self.assertEqual(found[ref], gnd, f"{ref}'s GND pins in SOLDERING.md")

    def test_the_short_check_names_j1s_supply_pins(self):
        nets = pad_nets(self.parts["J1"])
        for pin, net, label in (("1", "+3V3", "3V3"), ("2", "+5V", "5V"), ("6", "GND", "GND")):
            with self.subTest(pin=pin):
                self.assertEqual(nets[pin], net)
                self.assertIn(f"pin {pin} ({label})", self.guide)

    def test_j1_is_the_only_part_on_the_underside(self):
        # The guide says loudly that J1 goes on the underside and every other part on top.
        under = {ref for ref, fp in self.parts.items() if value(fp, "layer") == "B.Cu"}
        self.assertEqual(under, {"J1"})
        self.assertRegex(self.guide, r"\*\*[^*]*underside[^*]*\*\*")

    def test_the_readme_links_the_guide(self):
        self.assertIn("(SOLDERING.md)", README.read_text())


if __name__ == "__main__":
    unittest.main()
