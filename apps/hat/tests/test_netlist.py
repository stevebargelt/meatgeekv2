"""Checks the netlist KiCad exports from the schematic against the spec (issues #383, #385, #386).

It reads only the exported netlist, never hat/circuit.py, so it tests what KiCad sees.
Run through ./check.sh, which exports build/meatgeek-hat.net first. HAT_NETLIST overrides the path.
Parts are found by what they connect to, or by their value, never assumed from circuit.py's layout;
only J1 (the Pi header) and U1 (the MCP3008) are named, as the spec names them.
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

# Pi 4 header pins (J1), physical numbering
PI_3V3 = ("1", "17")
PI_5V = ("2", "4")
PI_GND = ("6", "9", "14", "20", "25", "30", "34", "39")
PI_SDA, PI_SCL = "3", "5"  # GPIO2, GPIO3
PI_RST = "11"  # GPIO17
PI_BUSY = "18"  # GPIO24
PI_MOSI, PI_MISO, PI_DC, PI_SCLK, PI_CE0, PI_CE1 = "19", "21", "22", "23", "24", "26"
PI_ID_SD, PI_ID_SC = "27", "28"  # GPIO0, GPIO1
PI_BUTTON, PI_LED = "29", "31"  # GPIO5, GPIO6
PI_USED = set(PI_3V3 + PI_5V + PI_GND) | {
    PI_SDA, PI_SCL, PI_RST, PI_BUSY, PI_MOSI, PI_MISO, PI_DC, PI_SCLK, PI_CE0, PI_CE1,
    PI_ID_SD, PI_ID_SC, PI_BUTTON, PI_LED}

# MCP3008 SOIC-16 pins (U1)
CH = {i: str(i + 1) for i in range(8)}
DGND, CS, DIN, DOUT, CLK, AGND, VREF, VDD = "9", "10", "11", "12", "13", "14", "15", "16"

# The five Ports: jack value (silkscreen label) and ADC channel.
PORTS = [("SMOKER", 0), ("FOOD 1", 1), ("FOOD 2", 2), ("FOOD 3", 3), ("FOOD 4", 4)]

# 24C32 SOIC-8 pins
EE_A0, EE_A1, EE_A2, EE_VSS, EE_SDA, EE_SCL, EE_WP, EE_VCC = "1", "2", "3", "4", "5", "6", "7", "8"
# BSS138 SOT-23 pins
Q_G, Q_S, Q_D = "1", "2", "3"
# LED: KiCad's convention, pin 1 cathode, pin 2 anode
LED_K, LED_A = "1", "2"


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

    def pins_of(self, ref):
        return {pin for (r, pin) in self.net_of if r == ref}

    def dnp(self, ref):
        return "dnp" in self.parts[ref]["props"]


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

    def members(self, ref, pin):
        net = self.nl.net(ref, pin)
        self.assertIsNotNone(net, f"{ref} pin {pin} is not connected")
        return self.nl.members[net]

    def unconnected(self, ref, pin):
        net = self.nl.net(ref, pin)
        return net is None or len(self.nl.members[net]) <= 1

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

    def one_two_pin_between(self, net_a, net_b, prefix, what):
        found = self.two_pin_between(net_a, net_b, prefix)
        self.assertEqual(len(found), 1, f"expected one {what}, found {found}")
        return found[0]

    def by_value(self, val, prefix="J"):
        found = [r for r, p in self.nl.parts.items() if p["value"] == val and r.startswith(prefix)]
        self.assertEqual(len(found), 1, f"expected one {prefix} part valued {val!r}, found {found}")
        return found[0]

    def by_footprint(self, fragment, prefix):
        found = [r for r, p in self.nl.parts.items()
                 if fragment in (p["footprint"] or "") and r.startswith(prefix)]
        self.assertEqual(len(found), 1, f"expected one {prefix} part with {fragment!r}, found {found}")
        return found[0]

    def pi(self, pin):
        return self.nl.net("J1", pin)

    @property
    def gnd(self):
        return self.pi(PI_GND[0])

    @property
    def pi_3v3(self):
        return self.pi(PI_3V3[0])

    @property
    def analog(self):
        return self.nl.net("U1", VDD)

    @property
    def eink(self):
        return self.by_footprint("PinHeader_1x08", "J")

    @property
    def display(self):
        return self.by_footprint("PinHeader_1x04", "J")

    @property
    def spare(self):
        return self.by_footprint("PinHeader_1x05", "J")

    @property
    def jumper(self):
        return self.by_footprint("PinHeader_1x03", "JP")

    # --- Pi header and power ---------------------------------------------------------------

    def test_pi_ground_pins_are_one_net(self):
        for pin in PI_GND:
            self.assertSameNet(("J1", PI_GND[0]), ("J1", pin))

    def test_pi_3v3_pins_are_one_net_separate_from_ground(self):
        self.assertSameNet(("J1", "1"), ("J1", "17"))
        self.assertNotSameNet(("J1", "1"), ("J1", PI_GND[0]))

    def test_pin_map_3v3_feeds_exactly_the_bead_gates_jumper_eink_and_eeprom(self):
        # The spec's 3.3V row: the analog rail's ferrite bead, the level shifters' gates, the display
        # jumper's 3.3V side, the e-ink VCC and the (not populated) EEPROM with its pull-ups and cap.
        v = self.pi_3v3
        bead = self.one_two_pin_between(v, self.analog, "FB", "ferrite bead")
        gates = {(q, Q_G) for q, _ in self.members("J1", PI_SDA) | self.members("J1", PI_SCL) if q != "J1"}
        u2 = self.by_footprint("SOIC-8", "U")
        eeprom_parts = {(r, p) for r, p in self.nl.members[v]
                        if r in self.eeprom_group()[1] and r != u2}
        self.assertEqual(len(eeprom_parts), 4, "three pull-ups and the decoupling capacitor")
        expected = ({("J1", "1"), ("J1", "17"), (self.jumper, "3"), (self.eink, "1"), (u2, EE_VCC)}
                    | {n for n in self.nl.members[v] if n[0] == bead} | gates | eeprom_parts)
        self.assertEqual(len(gates), 2, gates)
        self.assertEqual(self.nl.members[v], expected)

    def test_pi_5v_goes_to_the_display_jumper_only(self):
        self.assertSameNet(("J1", "2"), ("J1", "4"))
        self.assertEqual(self.members("J1", "2"), {("J1", "2"), ("J1", "4"), (self.jumper, "1")})

    def test_every_other_header_pin_is_unconnected(self):
        for pin in (str(n) for n in range(1, 41)):
            if pin not in PI_USED:
                with self.subTest(pin=pin):
                    self.assertTrue(self.unconnected("J1", pin), f"J1 pin {pin} should be no-connect")

    def test_analog_rail_comes_from_pi_3v3_through_a_ferrite_bead(self):
        self.assertNotEqual(self.analog, self.pi_3v3, "VDD must be on the analog rail, not the Pi's 3.3V")
        self.one_two_pin_between(self.pi_3v3, self.analog, "FB", "ferrite bead from 3.3V to the analog rail")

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

    # --- Pin map: each signal row of the spec's table, as the exact set of pins on the net ---

    def test_pin_map_spi0(self):
        eink = self.eink
        self.assertEqual(self.members("J1", PI_MOSI), {("J1", PI_MOSI), ("U1", DIN), (eink, "3")})  # GPIO10
        self.assertEqual(self.members("J1", PI_MISO), {("J1", PI_MISO), ("U1", DOUT)})  # GPIO9
        self.assertEqual(self.members("J1", PI_SCLK), {("J1", PI_SCLK), ("U1", CLK), (eink, "4")})  # GPIO11
        self.assertEqual(self.members("J1", PI_CE0), {("J1", PI_CE0), ("U1", CS)})  # GPIO8
        self.assertEqual(self.members("J1", PI_CE1), {("J1", PI_CE1), (eink, "5")})  # GPIO7

    def test_pin_map_eink_control(self):
        eink = self.eink
        self.assertEqual(self.members("J1", PI_DC), {("J1", PI_DC), (eink, "6")})  # GPIO25
        self.assertEqual(self.members("J1", PI_RST), {("J1", PI_RST), (eink, "7")})  # GPIO17
        self.assertEqual(self.members("J1", PI_BUSY), {("J1", PI_BUSY), (eink, "8")})  # GPIO24

    def test_pin_map_i2c1_goes_only_to_a_level_shifter(self):
        # No pull-up on the Pi side: the Pi 4 has its own 1.8k to 3.3V.
        for pin in (PI_SDA, PI_SCL):
            with self.subTest(pin=pin):
                others = self.members("J1", pin) - {("J1", pin)}
                self.assertEqual(len(others), 1, others)
                (q, qpin), = others
                self.assertTrue(q.startswith("Q"), q)
                self.assertEqual(qpin, Q_S, "the Pi side is the MOSFET's source")

    def test_pin_map_button_and_led(self):
        # GPIO5 reaches the switch only through its 1k series resistor (#457)
        button = self.members("J1", PI_BUTTON) - {("J1", PI_BUTTON)}
        self.assertEqual(len(button), 1, button)
        self.assertTrue(next(iter(button))[0].startswith("R"), "GPIO5 meets the button's series resistor")
        led_net = self.members("J1", PI_LED) - {("J1", PI_LED)}  # GPIO6
        self.assertEqual(len(led_net), 1, led_net)
        self.assertTrue(next(iter(led_net))[0].startswith("R"), "GPIO6 drives the LED's series resistor")

    def test_pin_map_id_eeprom(self):
        u2 = self.by_footprint("SOIC-8", "U")
        for pi_pin, ee_pin in ((PI_ID_SD, EE_SDA), (PI_ID_SC, EE_SCL)):  # GPIO0, GPIO1
            with self.subTest(pi_pin=pi_pin):
                net = self.nl.net("J1", pi_pin)
                pull = self.one_two_pin_between(net, self.pi_3v3, "R", f"pull-up on J1 pin {pi_pin}")
                self.assertEqual(self.nl.parts[pull]["value"], "3.9k")
                self.assertEqual(self.members("J1", pi_pin), {("J1", pi_pin), (u2, ee_pin)} |
                                 {n for n in self.nl.members[net] if n[0] == pull})
        self.assertNotSameNet(("J1", PI_ID_SD), ("J1", PI_SDA))
        self.assertNotSameNet(("J1", PI_ID_SC), ("J1", PI_SCL))

    # --- Ports -----------------------------------------------------------------------------

    def port(self, label, ch):
        """(jack, tip net, the parts of the Port's circuit) for one Port, asserting the circuit."""
        jack = self.by_value(label)
        tip = self.nl.net(jack, "T")
        adc = self.nl.net("U1", CH[ch])
        top = self.one_two_pin_between(self.analog, tip, "R", f"{label}: divider resistor")
        tvs = self.one_two_pin_between(tip, self.gnd, "D", f"{label}: TVS diode to ground")
        series = self.one_two_pin_between(tip, adc, "R", f"{label}: series resistor tip to CH{ch}")
        shunt = self.one_two_pin_between(adc, self.gnd, "C", f"{label}: capacitor at CH{ch}")
        return jack, tip, adc, {"jack": jack, "top": top, "tvs": tvs, "series": series, "shunt": shunt}

    def test_each_port_is_a_stereo_right_angle_jack(self):
        for label, _ in PORTS:
            with self.subTest(port=label):
                fp = self.nl.parts[self.by_value(label)]["footprint"]
                self.assertIn("Jack_3.5mm", fp)
                self.assertIn("Horizontal", fp)

    def test_each_port_ring_and_sleeve_on_ground(self):
        for label, _ in PORTS:
            with self.subTest(port=label):
                jack = self.by_value(label)
                self.assertSameNet((jack, "R"), ("J1", PI_GND[0]))
                self.assertSameNet((jack, "S"), ("J1", PI_GND[0]))
                self.assertNotEqual(self.nl.net(jack, "T"), self.gnd)

    def test_each_port_tip_has_1k_0_1pct_from_the_analog_rail(self):
        for label, ch in PORTS:
            with self.subTest(port=label):
                _, _, _, parts = self.port(label, ch)
                self.assertEqual(self.nl.parts[parts["top"]]["value"], "1k 0.1%")

    def test_each_port_tip_has_a_tvs_to_ground_cathode_on_the_tip(self):
        for label, ch in PORTS:
            with self.subTest(port=label):
                _, tip, _, parts = self.port(label, ch)
                self.assertEqual(self.nl.net(parts["tvs"], "1"), tip, "cathode (pin 1) on the tip")

    def test_each_port_reaches_its_channel_through_1k_with_100nF_at_the_adc_pin(self):
        for label, ch in PORTS:
            with self.subTest(port=label, ch=ch):
                _, tip, adc, parts = self.port(label, ch)
                self.assertNotEqual(adc, tip, f"CH{ch} must sit behind the RC filter, not on the tip")
                self.assertEqual(self.nl.parts[parts["series"]]["value"], "1k")
                self.assertEqual(self.nl.parts[parts["shunt"]]["value"], "100nF")
                self.assertEqual(len(self.nl.members[adc]), 3, f"CH{ch} net: U1, series R, shunt C only")

    def test_each_tip_net_holds_only_its_port_circuit(self):
        for label, ch in PORTS:
            with self.subTest(port=label):
                jack, tip, _, parts = self.port(label, ch)
                self.assertEqual({r for r, _ in self.nl.members[tip]},
                                 {jack, parts["top"], parts["tvs"], parts["series"]})

    def test_food_ports_copy_the_smoker_port_exactly(self):
        def spec(label, ch):
            _, _, _, parts = self.port(label, ch)
            out = {}
            for role, ref in parts.items():
                p = self.nl.parts[ref]
                f = {**p["props"], **p["fields"]}
                out[role] = (p["footprint"], f.get("LCSC"), None if role == "jack" else p["value"])
            return out

        smoker = spec(*PORTS[0])
        for label, ch in PORTS[1:]:
            with self.subTest(port=label):
                self.assertEqual(spec(label, ch), smoker)

    # --- Spare ADC header ------------------------------------------------------------------

    def test_ch5_to_ch7_go_only_to_the_spare_header(self):
        spare = self.spare
        for i, pin in ((5, "1"), (6, "2"), (7, "3")):
            with self.subTest(ch=i):
                self.assertEqual(self.members("U1", CH[i]), {("U1", CH[i]), (spare, pin)})

    def test_spare_header_carries_analog_3v3_and_ground(self):
        spare = self.spare
        self.assertEqual(self.nl.pins_of(spare), {"1", "2", "3", "4", "5"})
        self.assertEqual(self.nl.net(spare, "4"), self.analog)
        self.assertEqual(self.nl.net(spare, "5"), self.gnd)

    # --- I2C display header ----------------------------------------------------------------

    def test_display_header_is_gnd_vcc_sda_scl(self):
        d = self.display
        self.assertEqual(self.nl.pins_of(d), {"1", "2", "3", "4"})
        self.assertEqual(self.nl.net(d, "1"), self.gnd)
        vcc = self.nl.net(d, "2")
        self.assertNotIn(vcc, (self.gnd, self.pi_3v3, self.pi("2"), self.analog))

    def test_display_vcc_comes_only_from_the_jumper(self):
        d, jp = self.display, self.jumper
        vcc = self.nl.net(d, "2")
        # Besides the header and the jumper's middle pin, only the two display-side pull-ups touch it.
        pulls = {self.one_two_pin_between(self.nl.net(d, pin), vcc, "R", f"pull-up on J8 pin {pin}")
                 for pin in ("3", "4")}
        self.assertEqual(len(pulls), 2, pulls)
        self.assertEqual({r for r, _ in self.nl.members[vcc]}, {d, jp} | pulls)
        self.assertIn((jp, "2"), self.nl.members[vcc])
        self.assertEqual(self.nl.net(jp, "1"), self.pi("2"), "jumper pin 1 is 5V")
        self.assertEqual(self.nl.net(jp, "3"), self.pi_3v3, "jumper pin 3 is the Pi's 3.3V")

    def test_i2c_lines_pass_through_bss138_level_shifters(self):
        d = self.display
        vcc = self.nl.net(d, "2")
        for pi_pin, disp_pin in ((PI_SDA, "3"), (PI_SCL, "4")):
            with self.subTest(pi_pin=pi_pin):
                (q, _), = self.members("J1", pi_pin) - {("J1", pi_pin)}
                self.assertEqual(self.nl.parts[q]["value"], "BSS138")
                self.assertIn("SOT-23", self.nl.parts[q]["footprint"])
                self.assertEqual(self.nl.net(q, Q_G), self.pi_3v3, "gate on the Pi's 3.3V")
                disp = self.nl.net(d, disp_pin)
                self.assertEqual(self.nl.net(q, Q_D), disp, "drain on the display side")
                self.assertNotEqual(disp, self.pi(pi_pin))
                pull = self.one_two_pin_between(disp, vcc, "R", "display-side pull-up")
                self.assertEqual(self.nl.parts[pull]["value"], "10k")
                self.assertEqual({r for r, _ in self.nl.members[disp]}, {q, d, pull})

    # --- E-ink header ----------------------------------------------------------------------

    def test_eink_header_is_in_waveshare_order(self):
        e = self.eink
        self.assertEqual(self.nl.pins_of(e), {str(n) for n in range(1, 9)})
        self.assertEqual(self.nl.net(e, "1"), self.pi_3v3, "VCC 3.3V")
        self.assertEqual(self.nl.net(e, "2"), self.gnd, "GND")
        for pin, pi_pin in (("3", PI_MOSI), ("4", PI_SCLK), ("5", PI_CE1), ("6", PI_DC),
                            ("7", PI_RST), ("8", PI_BUSY)):
            with self.subTest(pin=pin):
                self.assertEqual(self.nl.net(e, pin), self.pi(pi_pin))

    # --- Button and status LED -------------------------------------------------------------

    def test_button_is_a_right_angle_switch_from_gpio5_to_ground(self):
        sw = self.by_footprint("SW_", "SW")
        self.assertRegex(self.nl.parts[sw]["footprint"], "Horizontal|Angled", "right-angle (side push)")
        self.assertEqual(self.nl.net(sw, "2"), self.gnd)
        # a 1k series resistor between GPIO5 and the switch, so a press cannot short the pin if
        # software ever drives it high (#457); no external pull-up: GPIO5 touches nothing else
        (r, rpin), = self.members("J1", PI_BUTTON) - {("J1", PI_BUTTON)}
        self.assertEqual(self.nl.parts[r]["value"], "1k")
        self.assertEqual(self.nl.parts[r]["fields"].get("LCSC"), "C21190", "the Basic 1k, as R2")
        other = self.nl.net(r, "2" if rpin == "1" else "1")
        self.assertEqual(self.nl.members[other], {(r, "2" if rpin == "1" else "1"), (sw, "1")})

    def test_status_led_is_active_high_on_gpio6_with_a_series_resistor(self):
        (r, rpin), = self.members("J1", PI_LED) - {("J1", PI_LED)}
        other = self.nl.net(r, "2" if rpin == "1" else "1")
        leds = [ref for ref, node_pin in self.nl.members[other] if ref.startswith("D") and node_pin == LED_A]
        self.assertEqual(len(leds), 1, "the resistor feeds one LED's anode")
        led = leds[0]
        self.assertIn("LED", self.nl.parts[led]["footprint"])
        self.assertEqual(self.nl.net(led, LED_K), self.gnd, "cathode to ground: GPIO6 high lights it")
        self.assertEqual(len(self.nl.members[other]), 2, "resistor-to-LED net holds only those two")

    # --- HAT ID EEPROM ---------------------------------------------------------------------

    def eeprom_group(self):
        """U2 and every part on its ID_SD, ID_SC and WP nets, besides the Pi header."""
        u2 = self.by_footprint("SOIC-8", "U")
        group = {u2}
        for pin in (EE_SDA, EE_SCL, EE_WP):
            group |= {r for r, _ in self.members(u2, pin)}
        # Its decoupling capacitor, found by connection alone: the DNP test then checks it is DNP.
        group.add(self.one_two_pin_between(self.nl.net(u2, EE_VCC), self.gnd, "C", "U2 decoupling capacitor"))
        return u2, group - {"J1"}

    def test_eeprom_is_a_soic8_24c32_wired_as_the_hat_id_eeprom(self):
        u2, group = self.eeprom_group()
        self.assertIn("24C32", self.nl.parts[u2]["value"])
        for pin in (EE_A0, EE_A1, EE_A2, EE_VSS):
            self.assertEqual(self.nl.net(u2, pin), self.gnd, f"pin {pin} to ground (address 0x50)")
        self.assertEqual(self.nl.net(u2, EE_VCC), self.pi_3v3)
        # pull-ups on ID_SD and ID_SC, and on WP so the EEPROM is write-protected by default
        for pin in (EE_SDA, EE_SCL, EE_WP):
            with self.subTest(pin=pin):
                self.one_two_pin_between(self.nl.net(u2, pin), self.pi_3v3, "R", f"pull-up on U2 pin {pin}")
        self.assertTrue(any(r.startswith("C") for r in group), "a decoupling capacitor")

    def test_eeprom_and_its_support_parts_are_not_populated_and_nothing_else_is(self):
        _, group = self.eeprom_group()
        dnp = {r for r in self.nl.parts if self.nl.dnp(r)}
        self.assertEqual(dnp, group)

    # --- BOM -------------------------------------------------------------------------------

    def hand_soldered(self):
        """The jacks and the button: soldered by hand, bought from DigiKey or Mouser (#387)."""
        return {self.by_value(label) for label, _ in PORTS} | {self.by_footprint("SW_", "SW")}

    def test_every_jlcpcb_part_has_a_footprint_an_lcsc_number_and_class(self):
        hand = self.hand_soldered()
        for ref, part in self.nl.parts.items():
            f = {**part["props"], **part["fields"]}
            with self.subTest(ref=ref):
                self.assertRegex(part["footprint"] or "", r"^[A-Za-z_0-9.]+:\S+$")
                if ref in hand:
                    continue
                self.assertRegex(f.get("LCSC", ""), r"^C\d+$")
                self.assertIn(f.get("JLC Class"), ("Basic", "Extended"))

    def test_hand_soldered_parts_name_a_part_and_a_source_and_stay_out_of_the_bom(self):
        for ref in self.hand_soldered():
            part = self.nl.parts[ref]
            f = {**part["props"], **part["fields"]}
            with self.subTest(ref=ref):
                self.assertTrue(f.get("MPN"), "a manufacturer part number")
                self.assertIn("DigiKey", f.get("Source", ""))
                self.assertFalse(f.get("LCSC"), "JLCPCB does not supply or place it")
                self.assertIn("exclude_from_bom", part["props"], "kept out of JLCPCB's BOM")

    def test_ports_use_the_9_3mm_cui_sj1_3533ng(self):
        for label, _ in PORTS:
            with self.subTest(port=label):
                part = self.nl.parts[self.by_value(label)]
                self.assertEqual(part["footprint"], "Connector_Audio:Jack_3.5mm_CUI_SJ1-3533NG_Horizontal")
                self.assertEqual(part["fields"].get("MPN"), "SJ1-3533NG")


if __name__ == "__main__":
    unittest.main()
