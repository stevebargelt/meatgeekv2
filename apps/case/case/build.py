"""Writes one STL and one 3MF per printable part: `python -m case.build [OUT_DIR]` (default: build/)."""

from __future__ import annotations

import sys
from collections.abc import Callable
from pathlib import Path

import cadquery as cq

from case import design as d
from case.base import back_wall_test_piece, base, button_wall_test_piece
from case.buttonwall import button_cap
from case.displays import PROFILES
from case.lid import clip, lid, plate

# STL tessellation: fine enough that a 6.6 mm jack hole prints round.
LINEAR_TOLERANCE = 0.01
ANGULAR_TOLERANCE = 0.1

# Each part's name (its file name) and how to build it in its assembled position.
PARTS: dict[str, Callable[[], cq.Workplane]] = {
    "base": base,
    "back-wall-test-piece": back_wall_test_piece,
    "button-wall-test-piece": button_wall_test_piece,
    "button-cap": button_cap,
    "lid": lid,
    # One front plate per display profile: plate-lcd-2004, ...
    **{f"plate-{name}": (lambda pr=pr: plate(pr)) for name, pr in PROFILES.items()},
    # A clipped display's clip, alike at each of its four posts: print four. clip-oled-242, ...
    **{f"clip-{name}": (lambda pr=pr: clip(pr)) for name, pr in PROFILES.items() if pr.mount == "clips"},
}

# Parts that don't print in their assembled orientation: degrees to turn each about the y axis, then
# about the x axis, first. The cap's axis runs along x; turned +90 degrees about y, its inner end (the
# flange's flat face) faces down. The lid turns over onto its flat top. A plate's front faces out of
# the sloped face, (90 + tilt) degrees from straight down: turned that far about x, it faces down.
TURN_ABOUT_Y: dict[str, float] = {"button-cap": 90.0, "lid": 180.0}
TURN_ABOUT_X: dict[str, float] = {f"{kind}-{name}": 90.0 + d.DISPLAY_TILT_DEGREES
                                  for name in PROFILES for kind in ("plate", "clip")}


def on_the_bed(part: cq.Workplane, turn_about_y: float = 0.0, turn_about_x: float = 0.0) -> cq.Workplane:
    """The part as it prints: its flat face on z = 0, its footprint at the origin's corner.

    Parts are modelled in the HAT board frame, which is left-handed (seen from above, x runs right and
    y runs down toward the jack edge, with z up), so the real part is the model mirrored in y. A part
    prints in its assembled orientation, floor down, unless `turn_about_y` and `turn_about_x` turn it first.
    """
    turned = part.rotate((0, 0, 0), (0, 1, 0), turn_about_y).rotate((0, 0, 0), (1, 0, 0), turn_about_x)
    real = turned.mirror("XZ")
    bb = real.val().BoundingBox()
    return real.translate((-bb.xmin, -bb.ymin, -bb.zmin))


def export(name: str, part: cq.Workplane, out: Path) -> list[Path]:
    out.mkdir(parents=True, exist_ok=True)
    shape = on_the_bed(part, TURN_ABOUT_Y.get(name, 0.0), TURN_ABOUT_X.get(name, 0.0))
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
