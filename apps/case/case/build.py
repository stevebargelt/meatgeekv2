"""Writes one STL and one 3MF per printable part: `python -m case.build [OUT_DIR]` (default: build/)."""

from __future__ import annotations

import sys
from collections.abc import Callable
from pathlib import Path

import cadquery as cq

from case.base import back_wall_test_piece, base, button_wall_test_piece
from case.buttonwall import button_cap

# STL tessellation: fine enough that a 6.6 mm jack hole prints round.
LINEAR_TOLERANCE = 0.01
ANGULAR_TOLERANCE = 0.1

# Each part's name (its file name) and how to build it in its assembled position.
PARTS: dict[str, Callable[[], cq.Workplane]] = {
    "base": base,
    "back-wall-test-piece": back_wall_test_piece,
    "button-wall-test-piece": button_wall_test_piece,
    "button-cap": button_cap,
}

# Parts that don't print in their assembled orientation: degrees to turn each about the y axis first.
# The cap's axis runs along x; turned +90 degrees, its inner end (the flange's flat face) faces down.
TURN_ABOUT_Y: dict[str, float] = {"button-cap": 90.0}


def on_the_bed(part: cq.Workplane, turn_about_y: float = 0.0) -> cq.Workplane:
    """The part as it prints: its flat face on z = 0, its footprint at the origin's corner.

    Parts are modelled in the HAT board frame, which is left-handed (seen from above, x runs right and
    y runs down toward the jack edge, with z up), so the real part is the model mirrored in y. A part
    prints in its assembled orientation, floor down, unless `turn_about_y` turns it first.
    """
    real = part.rotate((0, 0, 0), (0, 1, 0), turn_about_y).mirror("XZ")
    bb = real.val().BoundingBox()
    return real.translate((-bb.xmin, -bb.ymin, -bb.zmin))


def export(name: str, part: cq.Workplane, out: Path) -> list[Path]:
    out.mkdir(parents=True, exist_ok=True)
    shape = on_the_bed(part, TURN_ABOUT_Y.get(name, 0.0))
    files = [out / f"{name}.stl", out / f"{name}.3mf"]
    cq.exporters.export(shape, str(files[0]), exportType="STL",
                        tolerance=LINEAR_TOLERANCE, angularTolerance=ANGULAR_TOLERANCE)
    cq.exporters.export(shape, str(files[1]), exportType="3MF",
                        tolerance=LINEAR_TOLERANCE, angularTolerance=ANGULAR_TOLERANCE)
    return files


def main(argv: list[str]) -> int:
    out = Path(argv[0]) if argv else Path(__file__).resolve().parent.parent / "build"
    for name, build in PARTS.items():
        for f in export(name, build(), out):
            print(f"wrote {f}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
