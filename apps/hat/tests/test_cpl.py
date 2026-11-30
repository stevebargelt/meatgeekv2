"""The CPL converter writes JLCPCB's columns from kicad-cli's placement CSV, and the order's BOM keeps
only the parts the CPL places."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from hat.cpl import placed_bom, to_jlcpcb  # noqa: E402

# What fab.sh's export gives: top-side surface-mount parts, millimetres from the board's bottom-left
# corner (the aux origin), y up.
KICAD = '''"Ref","Val","Package","PosX","PosY","Rot","Side"
"C1","10uF","C_0805_2012Metric",12.5000,30.2500,90.000000,top
"C3","100nF","C_0603_1608Metric",20.0000,26.0000,-90.000000,top
"SW1","BUTTON","SW_Push_1P1T-MP_NO_Horizontal_Alps_SKRTLAE010",61.7000,28.0000,-90.000000,top
'''

BOM = '''"Comment","Designator","Footprint","Quantity","LCSC Part #","JLC Class","MPN"
"10uF","C1","Capacitor_SMD:C_0805_2012Metric","1","C15850","Basic","CL21A106KAYNNNE"
"100nF","C2,C3","Capacitor_SMD:C_0603_1608Metric","2","C14663","Basic","CC0603KRX7R9BB104"
"Pi4_GPIO_2x20","J1","Connector_PinSocket_2.54mm:PinSocket_2x20_P2.54mm_Vertical","1","C5124634","Extended","BOOMELE 2.54-2*20P"
"BUTTON","SW1","Button_Switch_SMD:SW_Push_1P1T-MP_NO_Horizontal_Alps_SKRTLAE010","1","C110293","Extended","SKRTLAE010"
'''


class CplTest(unittest.TestCase):
    def test_jlcpcb_columns_units_layers_and_rotation(self):
        self.assertEqual(to_jlcpcb(KICAD).splitlines(), [
            "Designator,Mid X,Mid Y,Layer,Rotation",
            "C1,12.5000mm,30.2500mm,Top,90",
            "C3,20.0000mm,26.0000mm,Top,270",
            "SW1,61.7000mm,28.0000mm,Top,270",
        ])

    def test_bottom_side_parts_are_labelled_bottom(self):
        row = '"J1","x","y",8.3700,51.7300,-90.000000,bottom\n'
        self.assertEqual(to_jlcpcb(KICAD.splitlines(keepends=True)[0] + row).splitlines()[1],
                         "J1,8.3700mm,51.7300mm,Bottom,270")

    def test_bom_keeps_only_placed_parts_and_recounts(self):
        self.assertEqual(placed_bom(BOM, KICAD).splitlines(), [
            '"Comment","Designator","Footprint","Quantity","LCSC Part #","JLC Class","MPN"',
            '"10uF","C1","Capacitor_SMD:C_0805_2012Metric","1","C15850","Basic","CL21A106KAYNNNE"',
            '"100nF","C3","Capacitor_SMD:C_0603_1608Metric","1","C14663","Basic","CC0603KRX7R9BB104"',
            '"BUTTON","SW1","Button_Switch_SMD:SW_Push_1P1T-MP_NO_Horizontal_Alps_SKRTLAE010","1",'
            '"C110293","Extended","SKRTLAE010"',
        ])


if __name__ == "__main__":
    unittest.main()
