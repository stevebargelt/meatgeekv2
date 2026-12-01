"""The button-wall test piece and the captive button cap (#536).

The piece is the base's left wall, the microSD and button end, up to the split, on a floor strip
with the bosses for H1 and H3. Its outer face is where the back wall's ends are (`case.backwall`); it
stands in to the boards' clearance, so it is thicker than 2.4 mm, with a pocket that keeps 2.4 mm of
wall in front of the microSD card. The cap sits in a round hole on SW1's plunger axis. It goes in from
inside, before the stack; its inner flange, wider than the hole, rests on the wall's inner face and
keeps it from falling out. At rest it is 0.5 mm clear of the plunger's tip, its outer face 1 mm below
the wall's outer surface.

Both are built in their assembled positions in the HAT board frame (see `case.board`).
"""

from __future__ import annotations

from dataclasses import dataclass

import cadquery as cq

from case import design as d
from case import parts as p
from case.backwall import box, layout, with_bosses
from case.board import HatBoard, read_board

FLOOR_STRIP_BEYOND_HOLES = 7.5  # the strip runs this far past H1 and H3, in x and in y


@dataclass(frozen=True)
class Seat:
    """Where the left wall and the button cap sit, along x: from the wall's outer face in."""

    outer_x: float  # the wall's outer surface
    inner_x: float  # the wall's inner face, where the cap's flange rests
    axis_y: float
    axis_z: float
    tip_x: float  # SW1's plunger tip


def seat(board: HatBoard) -> Seat:
    sw1 = board.parts["SW1"].fab
    tip_x = sw1[0]
    cap_inner_x = tip_x - d.BUTTON_REST_GAP
    return Seat(
        outer_x=layout(board).x0,
        inner_x=cap_inner_x - d.BUTTON_FLANGE_THICKNESS,
        axis_y=(sw1[1] + sw1[3]) / 2,
        axis_z=p.HAT_TOP_Z + p.BUTTON_AXIS_ABOVE_HAT,
        tip_x=tip_x,
    )


def _x_cylinder(y, z, radius, x0, x1) -> cq.Workplane:
    return cq.Workplane(cq.Solid.makeCylinder(radius, x1 - x0, cq.Vector(x0, y, z), cq.Vector(1, 0, 0)))


def button_wall_test_piece(board: HatBoard | None = None) -> cq.Workplane:
    board = board or read_board()
    w = layout(board)
    s = seat(board)
    if s.inner_x > -d.CLEARANCE:
        raise ValueError(f"the wall's inner face, x {s.inner_x:.2f}, would not clear the boards' edge")
    holes = [board.holes[h] for h in ("H1", "H3")]
    y0 = min(y for _, y in holes) - FLOOR_STRIP_BEYOND_HOLES
    y1 = max(y for _, y in holes) + FLOOR_STRIP_BEYOND_HOLES
    x1 = max(x for x, _ in holes) + FLOOR_STRIP_BEYOND_HOLES

    wall = box(s.outer_x, y0, w.floor_bottom_z, s.inner_x, y1, w.split_z)
    floor = box(s.outer_x, y0, w.floor_bottom_z, x1, y1, w.floor_top_z)
    piece = with_bosses(wall.union(floor), board, w, ("H1", "H3"))

    # The microSD card, under the Pi 4: a pocket in the inside face that leaves the wall's 2.4 mm skin.
    half = p.MICRO_SD_CARD_WIDTH / 2 + d.MICRO_SD_POCKET_MARGIN
    cy = p.PI_MICRO_SD_CENTRE_Y_ESTIMATE
    piece = piece.cut(box(s.outer_x + d.WALL, cy - half, w.floor_top_z, s.inner_x + 1, cy + half,
                          p.PI_UNDERSIDE_Z))

    piece = piece.cut(_x_cylinder(s.axis_y, s.axis_z, d.BUTTON_HOLE_DIAMETER / 2, s.outer_x - 1, s.inner_x + 1))
    return piece


def button_cap(board: HatBoard | None = None) -> cq.Workplane:
    """The cap at rest: a shaft through the hole and a flange on the inside, against the wall."""
    s = seat(board or read_board())
    shaft_r = d.BUTTON_HOLE_DIAMETER / 2 - d.BUTTON_SLIDE
    shaft = _x_cylinder(s.axis_y, s.axis_z, shaft_r, s.outer_x + d.BUTTON_CAP_RECESS, s.inner_x)
    flange = _x_cylinder(s.axis_y, s.axis_z, d.BUTTON_FLANGE_DIAMETER / 2, s.inner_x,
                         s.inner_x + d.BUTTON_FLANGE_THICKNESS)
    return shaft.union(flange)
