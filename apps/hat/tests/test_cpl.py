"""The CPL converter writes JLCPCB's columns from kicad-cli's placement CSV."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from hat.cpl import to_jlcpcb  # noqa: E402

KICAD = '''"Ref","Val","Package","PosX","PosY","Rot","Side"
"C1","10uF","C_0805_2012Metric",12.5000,-30.2500,90.000000,top
"J1","Pi4_GPIO_2x20","PinSocket_2x20_P2.54mm_Vertical",8.3700,-4.7700,-90.000000,bottom
'''


class CplTest(unittest.TestCase):
    def test_jlcpcb_columns_units_layers_and_rotation(self):
        self.assertEqual(to_jlcpcb(KICAD).splitlines(), [
            "Designator,Mid X,Mid Y,Layer,Rotation",
            "C1,12.5000mm,-30.2500mm,Top,90",
            "J1,8.3700mm,-4.7700mm,Bottom,270",
        ])


if __name__ == "__main__":
    unittest.main()
