"""The base's left wall, the microSD and button end (#536), and the captive button cap.

The left wall's outer face is where the back wall's ends are (`case.backwall`); it stands in to the
boards' clearance, so it is thicker than 2.4 mm, with a pocket that keeps 2.4 mm of wall in front of
the microSD card. The cap sits in a round hole on SW1's plunger axis. It goes in from inside, before
the stack; its inner flange, wider than the hole, rests on the wall's inner face and keeps it from
falling out. At rest it is 0.5 mm clear of the plunger's tip, its outer face 1 mm below the wall's
outer surface.

`case.base` builds the base with this wall; the button-wall test piece is a section of that base.
Both the wall and the cap are placed in their assembled positions in the HAT board frame (see
`case.board`).
"""

from __future__ import annotations

from dataclasses import dataclass

import cadquery as cq

from case import design as d
from case import parts as p
from case.backwall import BackWall, box, layout
from case.board import HatBoard, read_board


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


def micro_sd_pocket_y() -> tuple[float, float]:
    """The microSD pocket's ends along y: the card's width and the pocket's margin each side."""
    half = p.MICRO_SD_CARD_WIDTH / 2 + d.MICRO_SD_POCKET_MARGIN
    return p.PI_MICRO_SD_CENTRE_Y_ESTIMATE - half, p.PI_MICRO_SD_CENTRE_Y_ESTIMATE + half


def cut_button_wall(piece: cq.Workplane, w: BackWall, s: Seat) -> cq.Workplane:
    """The piece with the left wall's microSD pocket and button hole cut into it."""
    # The microSD card, under the Pi 4: a pocket in the inside face that leaves the wall's 2.4 mm skin.
    # The card's top is the Pi 4's underside; the pocket clears it by the clearance, like every side.
    y0, y1 = micro_sd_pocket_y()
    piece = piece.cut(box(s.outer_x + d.WALL, y0, w.floor_top_z, s.inner_x + 1, y1,
                          p.PI_UNDERSIDE_Z + d.CLEARANCE))
    return piece.cut(_x_cylinder(s.axis_y, s.axis_z, d.BUTTON_HOLE_DIAMETER / 2, s.outer_x - 1, s.inner_x + 1))


def button_cap(board: HatBoard | None = None) -> cq.Workplane:
    """The cap at rest: a shaft through the hole and a flange on the inside, against the wall."""
    s = seat(board or read_board())
    shaft_r = d.BUTTON_HOLE_DIAMETER / 2 - d.BUTTON_SLIDE
    shaft = _x_cylinder(s.axis_y, s.axis_z, shaft_r, s.outer_x + d.BUTTON_CAP_RECESS, s.inner_x)
    flange = _x_cylinder(s.axis_y, s.axis_z, d.BUTTON_FLANGE_DIAMETER / 2, s.inner_x,
                         s.inner_x + d.BUTTON_FLANGE_THICKNESS)
    return shaft.union(flange)
