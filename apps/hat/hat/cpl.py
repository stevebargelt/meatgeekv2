"""Writes JLCPCB's CPL and assembly BOM from kicad-cli's placement CSV and the schematic BOM.

Run: python3 -m hat.cpl POS.csv BOM.csv OUT_CPL.csv OUT_BOM.csv

kicad-cli writes Ref,Val,Package,PosX,PosY,Rot,Side; JLCPCB reads Designator,Mid X,Mid Y,Layer,
Rotation, with millimetre units and the layer as Top or Bottom. JLCPCB assembles only what the CPL
places (#383: surface-mount assembly on one side), so the order's BOM keeps only those designators;
the through-hole parts are left to the builder.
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


def placed_bom(bom_csv: str, kicad_csv: str) -> str:
    """The BOM rows narrowed to the designators the placement file places, quantities recounted."""
    placed = {row["Ref"] for row in csv.DictReader(io.StringIO(kicad_csv))}
    reader = csv.DictReader(io.StringIO(bom_csv))
    out = io.StringIO()
    w = csv.DictWriter(out, fieldnames=reader.fieldnames, quoting=csv.QUOTE_ALL, lineterminator="\n")
    w.writeheader()
    for row in reader:
        refs = [r for r in row["Designator"].split(",") if r in placed]
        if refs:
            w.writerow({**row, "Designator": ",".join(refs), "Quantity": str(len(refs))})
    return out.getvalue()


def main(argv):
    pos, bom, cpl_out, bom_out = argv[1:5]
    with open(pos, newline="") as f:
        placement = f.read()
    with open(bom, newline="") as f:
        schematic_bom = f.read()
    with open(cpl_out, "w", newline="") as f:
        f.write(to_jlcpcb(placement))
    with open(bom_out, "w", newline="") as f:
        f.write(placed_bom(schematic_bom, placement))


if __name__ == "__main__":
    main(sys.argv)
