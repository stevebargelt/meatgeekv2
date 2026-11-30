"""Checks the netlist KiCad exports from the schematic against the spec (issue #383, #385).

It reads only the exported netlist, never hat/circuit.py, so it tests what KiCad sees.
Run through ./check.sh, which exports build/meatgeek-hat.net first. HAT_NETLIST overrides the path.
"""

from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))

from hat.sexpr import child, children, parse, value  # noqa: E402

NETLIST = Path(os.environ.get("HAT_NETLIST", HERE / "build" / "meatgeek-hat.net"))

# Pi 4 header pins (J1)
PI_3V3 = ("1", "17")
PI_GND = ("6", "9", "14", "20", "25", "30", "34", "39")
PI_MOSI, PI_MISO, PI_SCLK, PI_CE0 = "19", "21", "23", "24"
# MCP3008 SOIC-16 pins (U1)
CH = {i: str(i + 1) for i in range(8)}
DGND, CS, DIN, DOUT, CLK, AGND, VREF, VDD = "9", "10", "11", "12", "13", "14", "15", "16"


class Netlist:
    def __init__(self, path: Path):
        tree = parse(path.read_text())
        self.parts = {}
        for comp in children(child(tree, "components"), "comp"):
            fields = {}
            for f in children(child(comp, "fields") or [], "field"):
                fields[value(f, "name")] = f[2] if len(f) > 2 else ""
            props = {value(p, "name"): value(p, "value") for p in children(comp, "property")}
            self.parts[value(comp, "ref")] = {
                "value": value(comp, "value"), "footprint": value(comp, "footprint"),
                "fields": fields, "props": props,
            }
        self.net_of = {}
        self.members = {}
        for net in children(child(tree, "nets"), "net"):
            name = value(net, "name")
            nodes = {(value(n, "ref"), value(n, "pin")) for n in children(net, "node")}
            self.members[name] = nodes
            for node in nodes:
                self.net_of[node] = name

    def net(self, ref, pin):
        return self.net_of.get((ref, pin))


def find(nl: Netlist, predicate):
    found = [ref for ref, p in nl.parts.items() if predicate(ref, p)]
    return found


class NetlistTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not NETLIST.exists():
            # Fail, never skip: a skipped suite exits 0 and reads as a pass that checked nothing.
            raise FileNotFoundError(f"{NETLIST} missing: run apps/hat/check.sh, which exports it first")
        cls.nl = Netlist(NETLIST)

    # --- helpers ---------------------------------------------------------------------------

    def assertSameNet(self, a, b):
        na, nb = self.nl.net(*a), self.nl.net(*b)
        self.assertIsNotNone(na, f"{a} is not connected")
        self.assertEqual(na, nb, f"{a} and {b} should be on one net")

    def assertNotSameNet(self, a, b):
        self.assertNotEqual(self.nl.net(*a), self.nl.net(*b), f"{a} and {b} must not be on one net")

    def two_pin_between(self, net_a, net_b, prefix):
        """Refs of two-pin parts with the given prefix that join net_a and net_b."""
        out = []
        for ref in self.nl.parts:
            if not ref.startswith(prefix) or ref[len(prefix):][:1].isalpha():
                continue
            nets = {self.nl.net(ref, "1"), self.nl.net(ref, "2")}
            if nets == {net_a, net_b}:
                out.append(ref)
        return out

    @property
    def gnd(self):
        return self.nl.net("J1", PI_GND[0])

    @property
    def analog(self):
        return self.nl.net("U1", VDD)

    @property
    def tip(self):
        return self.nl.net("J2", "T")

    # --- Pi header and power ---------------------------------------------------------------

    def test_pi_ground_pins_are_one_net(self):
        for pin in PI_GND:
            self.assertSameNet(("J1", PI_GND[0]), ("J1", pin))

    def test_pi_3v3_pins_are_one_net_separate_from_ground(self):
        self.assertSameNet(("J1", "1"), ("J1", "17"))
        self.assertNotSameNet(("J1", "1"), ("J1", PI_GND[0]))

    def test_analog_rail_comes_from_pi_3v3_through_a_ferrite_bead(self):
        pi_3v3 = self.nl.net("J1", "1")
        self.assertNotEqual(self.analog, pi_3v3, "VDD must be on the analog rail, not the Pi's 3.3V")
        beads = self.two_pin_between(pi_3v3, self.analog, "FB")
        self.assertEqual(len(beads), 1, "one ferrite bead from the Pi's 3.3V to the analog rail")

    def test_analog_rail_has_10uF_and_100nF_to_ground(self):
        values = sorted(self.nl.parts[r]["value"] for r in self.two_pin_between(self.analog, self.gnd, "C"))
        self.assertIn("10uF", values)
        # rail bulk 100nF plus decoupling at VDD and at VREF
        self.assertGreaterEqual(values.count("100nF"), 3, values)

    # --- MCP3008 ---------------------------------------------------------------------------

    def test_mcp3008_is_the_soic16_part(self):
        self.assertEqual(self.nl.parts["U1"]["value"], "MCP3008-I/SL")
        self.assertIn("SOIC-16", self.nl.parts["U1"]["footprint"])

    def test_mcp3008_vdd_and_vref_on_the_analog_rail(self):
        self.assertSameNet(("U1", VDD), ("U1", VREF))
        self.assertNotSameNet(("U1", VDD), ("J1", PI_GND[0]))

    def test_mcp3008_grounds(self):
        self.assertSameNet(("U1", AGND), ("J1", PI_GND[0]))
        self.assertSameNet(("U1", DGND), ("J1", PI_GND[0]))

    def test_spi0_pin_map(self):
        self.assertSameNet(("J1", PI_MOSI), ("U1", DIN))  # GPIO10
        self.assertSameNet(("J1", PI_MISO), ("U1", DOUT))  # GPIO9
        self.assertSameNet(("J1", PI_SCLK), ("U1", CLK))  # GPIO11
        self.assertSameNet(("J1", PI_CE0), ("U1", CS))  # GPIO8
        spi = [self.nl.net("J1", p) for p in (PI_MOSI, PI_MISO, PI_SCLK, PI_CE0)]
        self.assertEqual(len(set(spi)), 4, "the four SPI lines are distinct nets")

    def test_unused_channels_are_unconnected_for_now(self):
        for i in range(1, 8):
            net = self.nl.net("U1", CH[i])
            members = self.nl.members.get(net, set())
            self.assertLessEqual(len(members), 1, f"CH{i} should be no-connect, found {members}")

    # --- Smoker Port -----------------------------------------------------------------------

    def test_smoker_port_is_a_stereo_right_angle_jack(self):
        jack = self.nl.parts["J2"]
        self.assertEqual(jack["value"], "SMOKER")
        self.assertIn("Jack_3.5mm", jack["footprint"])
        self.assertIn("Horizontal", jack["footprint"])

    def test_ring_and_sleeve_on_ground(self):
        self.assertSameNet(("J2", "R"), ("J1", PI_GND[0]))
        self.assertSameNet(("J2", "S"), ("J1", PI_GND[0]))
        self.assertNotEqual(self.tip, self.gnd)

    def test_tip_node_has_1k_0_1pct_from_the_analog_rail(self):
        top = self.two_pin_between(self.analog, self.tip, "R")
        self.assertEqual(len(top), 1, "one divider resistor from analog 3.3V to the tip")
        self.assertEqual(self.nl.parts[top[0]]["value"], "1k 0.1%")

    def test_tip_has_a_tvs_to_ground_cathode_on_the_tip(self):
        tvs = [r for r in self.two_pin_between(self.tip, self.gnd, "D")]
        self.assertEqual(len(tvs), 1, "one TVS/ESD diode from the tip to ground")
        self.assertEqual(self.nl.net(tvs[0], "1"), self.tip, "cathode (pin 1) on the tip")

    def test_tip_reaches_ch0_through_1k_with_100nF_at_the_adc_pin(self):
        ch0 = self.nl.net("U1", CH[0])
        self.assertNotEqual(ch0, self.tip, "CH0 must sit behind the RC filter, not on the tip")
        series = self.two_pin_between(self.tip, ch0, "R")
        self.assertEqual(len(series), 1, "one series resistor from the tip node to CH0")
        self.assertEqual(self.nl.parts[series[0]]["value"], "1k")
        shunt = self.two_pin_between(ch0, self.gnd, "C")
        self.assertEqual([self.nl.parts[c]["value"] for c in shunt], ["100nF"])
        self.assertEqual(len(self.nl.members[ch0]), 3, "CH0 net: U1 CH0, series R, shunt C only")

    # --- BOM -------------------------------------------------------------------------------

    def test_every_part_has_an_lcsc_number_and_class(self):
        for ref, part in self.nl.parts.items():
            f = {**part["props"], **part["fields"]}
            with self.subTest(ref=ref):
                self.assertRegex(f.get("LCSC", ""), r"^C\d+$")
                self.assertIn(f.get("JLC Class"), ("Basic", "Extended"))


if __name__ == "__main__":
    unittest.main()
