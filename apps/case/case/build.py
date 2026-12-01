"""Writes one STL and one 3MF per printable part: `python -m case.build [OUT_DIR]` (default: build/)."""

from __future__ import annotations

import sys
from collections.abc import Callable
from pathlib import Path

import cadquery as cq

from case.backwall import back_wall_test_piece

# STL tessellation: fine enough that a 6.6 mm jack hole prints round.
LINEAR_TOLERANCE = 0.01
ANGULAR_TOLERANCE = 0.1

# Each part's name (its file name) and how to build it in its assembled position.
PARTS: dict[str, Callable[[], cq.Workplane]] = {
    "back-wall-test-piece": back_wall_test_piece,
}


def on_the_bed(part: cq.Workplane) -> cq.Workplane:
    """The part as it prints: its flat face on z = 0, its footprint at the origin's corner.

    Parts are modelled in the HAT board frame, which is left-handed (seen from above, x runs right and
    y runs down toward the jack edge, with z up), so the real part is the model mirrored in y. Every part
    so far prints in its assembled orientation, floor down.
    """
    real = part.mirror("XZ")
    bb = real.val().BoundingBox()
    return real.translate((-bb.xmin, -bb.ymin, -bb.zmin))


def export(name: str, part: cq.Workplane, out: Path) -> list[Path]:
    out.mkdir(parents=True, exist_ok=True)
    shape = on_the_bed(part)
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
