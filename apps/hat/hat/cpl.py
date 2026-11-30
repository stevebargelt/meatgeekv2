"""Turns kicad-cli's placement CSV into JLCPCB's CPL file. Run: python3 -m hat.cpl IN.csv OUT.csv

kicad-cli writes Ref,Val,Package,PosX,PosY,Rot,Side; JLCPCB reads Designator,Mid X,Mid Y,Layer,
Rotation, with millimetre units and the layer as Top or Bottom.
"""

from __future__ import annotations

import csv
import io
import sys


def to_jlcpcb(kicad_csv: str) -> str:
    out = io.StringIO()
    w = csv.writer(out, lineterminator="\n")
    w.writerow(["Designator", "Mid X", "Mid Y", "Layer", "Rotation"])
    for row in csv.DictReader(io.StringIO(kicad_csv)):
        layer = {"top": "Top", "bottom": "Bottom"}[row["Side"].strip().lower()]
        w.writerow([row["Ref"], f"{float(row['PosX']):.4f}mm", f"{float(row['PosY']):.4f}mm", layer,
                    f"{float(row['Rot']) % 360:g}"])
    return out.getvalue()


def main(argv):
    src, dst = argv[1], argv[2]
    with open(src, newline="") as f:
        text = f.read()
    with open(dst, "w", newline="") as f:
        f.write(to_jlcpcb(text))


if __name__ == "__main__":
    main(sys.argv)
