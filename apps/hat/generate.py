"""Writes the KiCad project for the MeatGeek HAT from hat/circuit.py. Run: python3 generate.py"""

from __future__ import annotations

import json
from pathlib import Path

from hat import circuit, kicad

HERE = Path(__file__).resolve().parent
KICAD_DIR = HERE / "kicad"


def main() -> None:
    KICAD_DIR.mkdir(exist_ok=True)
    name = circuit.PROJECT
    (KICAD_DIR / f"{circuit.LIB}.kicad_sym").write_text(kicad.symbol_library(circuit.SYMBOLS))
    (KICAD_DIR / f"{name}.kicad_sch").write_text(
        kicad.schematic(name, circuit.LIB, circuit.SYMBOLS, circuit.PARTS, circuit.FLAGS, circuit.TITLE))
    (KICAD_DIR / "sym-lib-table").write_text(
        "(sym_lib_table\n  (version 7)\n"
        f'  (lib (name "{circuit.LIB}")(type "KiCad")(uri "${{KIPRJMOD}}/{circuit.LIB}.kicad_sym")(options "")(descr "MeatGeek HAT symbols, generated"))\n'
        ")\n")
    pro = KICAD_DIR / f"{name}.kicad_pro"
    if not pro.exists():
        pro.write_text(json.dumps({"meta": {"filename": f"{name}.kicad_pro", "version": 1}}, indent=2) + "\n")
    print(f"wrote {KICAD_DIR.relative_to(HERE)}/{name}.kicad_sch")


if __name__ == "__main__":
    main()
