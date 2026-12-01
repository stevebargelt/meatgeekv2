"""The CPL converter writes JLCPCB's columns from kicad-cli's placement CSV, and the order's BOM keeps
only the parts the CPL places. For every part JLCPCB assembles, JLCPCB's own footprint turned to the
CPL's rotation puts each pin on the pad the board gives it (#457)."""

from __future__ import annotations

import math
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from hat.cpl import jlcpcb_rotation, placed_bom, to_jlcpcb  # noqa: E402
from hat.sexpr import child, children, parse, value  # noqa: E402

BOARD = Path(__file__).resolve().parent.parent / "kicad" / "meatgeek-hat.kicad_pcb"

# JLCPCB's footprint for each LCSC part it assembles: EasyEDA's package name and pad centres in mm
# from the footprint's centre, at 0 degrees, y down. From
# https://easyeda.com/api/products/<LCSC>/components?version=6.4.19.5 (packageDetail.dataStr: each
# PAD's x and y, less the head's, in EasyEDA's 10 mil units).
EASYEDA = {
    "C1520159": ("SOIC-16_L9.9-W3.9-P1.27-LS6.0-BL", {
        **{str(n): (-4.445 + (n - 1) * 1.27, 2.736) for n in range(1, 9)},
        **{str(n): (4.445 - (n - 9) * 1.27, -2.736) for n in range(9, 17)}}),
    "C78284": ("SOT-23-3_L2.9-W1.3-P1.90-LS2.4-BR", {"1": (1.0, 0.95), "2": (1.0, -0.95), "3": (-1.0, 0.0)}),
    "C61148": ("SOD-523F_L1.2-W0.8-LS1.7-RD", {"1": (-0.711, -0.005), "2": (0.711, 0.005)}),
    "C2286": ("LED-SMD_L1.6-W0.8-R-RD", {"1": (0.75, 0.0), "2": (-0.75, 0.0)}),
    "C15850": ("C0805", {"1": (-1.0, 0.0), "2": (1.0, 0.0)}),
    "C14663": ("C0603", {"1": (-0.7, 0.0), "2": (0.7, 0.0)}),
    "C1002": ("L0603", {"1": (-0.7, 0.0), "2": (0.7, 0.0)}),
    "C666921": ("R0603", {"1": (-0.753, 0.0), "2": (0.753, 0.0)}),
    "C21190": ("R0603", {"1": (-0.753, 0.0), "2": (0.753, 0.0)}),
    "C25804": ("R0603", {"1": (-0.753, 0.0), "2": (0.753, 0.0)}),
    "C23179": ("R0603", {"1": (-0.753, 0.0), "2": (0.753, 0.0)}),
}
# KiCad pad: EasyEDA pad, where the numbers differ. The LED's EasyEDA symbol names pin 2 K and pin 1
# A; KiCad's LED footprint has the cathode on pad 1.
PAD_MAP = {"C2286": {"1": "2", "2": "1"}}
# The pads of the two footprints differ in size, so their centres differ a little (SOIC-16: 0.26 mm)
PAD_TOL = 0.35


def _turn(x, y, deg):
    """A point of a footprint turned by deg, counter-clockwise as seen from the top, y down."""
    a = math.radians(deg)
    return x * math.cos(a) + y * math.sin(a), -x * math.sin(a) + y * math.cos(a)


def assembled_parts():
    """(ref, package, LCSC, KiCad rotation, {pad: local centre}) of each part the CPL places: what
    fab.sh's `pcb export pos --side front --smd-only --exclude-dnp` keeps."""
    parts = []
    for fp in children(parse(BOARD.read_text()), "footprint"):
        attr = child(fp, "attr") or []
        if (child(fp, "layer")[1] != "F.Cu" or "smd" not in attr or "exclude_from_pos_files" in attr
                or "dnp" in attr):
            continue
        props = {p[1]: p[2] for p in children(fp, "property")}
        at = child(fp, "at")
        pads = {p[1]: tuple(float(v) for v in child(p, "at")[1:3]) for p in children(fp, "pad")}
        parts.append((props["Reference"], fp[1].split(":")[1], props["LCSC"],
                      float(at[3]) if len(at) > 3 else 0.0, pads))
    return parts

# What fab.sh's export gives: top-side surface-mount parts, millimetres from the board's bottom-left
# corner (the aux origin), y up.
KICAD = '''"Ref","Val","Package","PosX","PosY","Rot","Side"
"C1","10uF","C_0805_2012Metric",12.5000,30.2500,90.000000,top
"C3","100nF","C_0603_1608Metric",20.0000,26.0000,-90.000000,top
"D6","STATUS","LED_0603_1608Metric",2.5000,28.5000,-90.000000,top
'''

BOM = '''"Comment","Designator","Footprint","Quantity","LCSC Part #","JLC Class","MPN"
"10uF","C1","Capacitor_SMD:C_0805_2012Metric","1","C15850","Basic","CL21A106KAYNNNE"
"100nF","C2,C3","Capacitor_SMD:C_0603_1608Metric","2","C14663","Basic","CC0603KRX7R9BB104"
"Pi4_GPIO_2x20","J1","Connector_PinSocket_2.54mm:PinSocket_2x20_P2.54mm_Vertical","1","C5124634","Extended","BOOMELE 2.54-2*20P"
"STATUS","D6","LED_SMD:LED_0603_1608Metric","1","C2286","Basic","KT-0603R"
'''


class CplTest(unittest.TestCase):
    def test_jlcpcb_columns_units_layers_and_rotation(self):
        self.assertEqual(to_jlcpcb(KICAD).splitlines(), [
            "Designator,Mid X,Mid Y,Layer,Rotation",
            "C1,12.5000mm,30.2500mm,Top,90",
            "C3,20.0000mm,26.0000mm,Top,270",
            "D6,2.5000mm,28.5000mm,Top,270",
        ])

    def test_rotation_correction_by_footprint(self):
        rows = ['"U1","MCP3008-I/SL","SOIC-16_3.9x9.9mm_P1.27mm",46.0,31.0,90.000000,top',
                '"Q1","BSS138","SOT-23",13.5,46.7,0.000000,top',
                '"D1","ESD 3.3V","D_SOD-523",10.2,18.9,90.000000,top']
        out = to_jlcpcb(KICAD.splitlines(keepends=True)[0] + "\n".join(rows) + "\n").splitlines()
        self.assertEqual([r.split(",")[-1] for r in out[1:]], ["0", "180", "90"])

    def test_jlcpcb_footprint_at_the_cpl_rotation_matches_every_pad(self):
        parts = assembled_parts()
        self.assertEqual(len(parts), 33, "the board's assembled parts changed; check the CPL")
        for ref, package, lcsc, rot, pads in parts:
            with self.subTest(ref=ref, package=package, lcsc=lcsc):
                self.assertIn(lcsc, EASYEDA, f"no JLCPCB footprint recorded for {lcsc}")
                jlc_pads = EASYEDA[lcsc][1]
                cpl_rot = jlcpcb_rotation(package, rot)
                jlc = {n: _turn(*xy, cpl_rot) for n, xy in jlc_pads.items()}
                for n, xy in pads.items():
                    want = PAD_MAP.get(lcsc, {}).get(n, n)
                    kx, ky = _turn(*xy, rot)
                    nearest = min(jlc, key=lambda m: math.dist(jlc[m], (kx, ky)))
                    self.assertEqual(nearest, want, f"KiCad pad {n} lands on JLCPCB pad {nearest}")
                    self.assertLess(math.dist(jlc[want], (kx, ky)), PAD_TOL, f"pad {n}")

    def test_bottom_side_parts_are_labelled_bottom(self):
        row = '"J1","x","y",8.3700,51.7300,-90.000000,bottom\n'
        self.assertEqual(to_jlcpcb(KICAD.splitlines(keepends=True)[0] + row).splitlines()[1],
                         "J1,8.3700mm,51.7300mm,Bottom,270")

    def test_bom_keeps_only_placed_parts_and_recounts(self):
        self.assertEqual(placed_bom(BOM, KICAD).splitlines(), [
            '"Comment","Designator","Footprint","Quantity","LCSC Part #","JLC Class","MPN"',
            '"10uF","C1","Capacitor_SMD:C_0805_2012Metric","1","C15850","Basic","CL21A106KAYNNNE"',
            '"100nF","C3","Capacitor_SMD:C_0603_1608Metric","1","C14663","Basic","CC0603KRX7R9BB104"',
            '"STATUS","D6","LED_SMD:LED_0603_1608Metric","1","C2286","Basic","KT-0603R"',
        ])


if __name__ == "__main__":
    unittest.main()
