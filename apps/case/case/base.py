"""The base (#537), and the two test-fit pieces cut from it.

The base is a tray up to the split (the jacks' axis): the back wall of `case.backwall` with its jack
half-holes, USB-C opening and pockets; the left wall of `case.buttonwall` with its button hole and
microSD pocket; a front wall with room in front of the boards for the display; and a closed right
end that clears the Pi 4's USB-A and Ethernet stack. On its floor stand four bosses under H1-H4,
with countersunk M2.5 holes from underneath. Four columns take the M3 x 8 mm lid screws from
underneath: two in the front corners, and two lugs on the outside of the side walls at the back,
where the stack leaves no room inside. Four shallow recesses in the bottom take the feet. Vent
slots low in the left and right walls draw air in (`case.finish`).

The test pieces are sections of this base, so what a test piece shows on the printer is what the
base will be. Everything is built in its assembled position in the HAT board frame (see
`case.board`); `case.build` lays each part on the print bed.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import cadquery as cq

from case import design as d
from case import parts as p
from case.backwall import (
    FLOOR_STRIP_BEYOND_HOLES,
    BackWall,
    box,
    cut_back_wall,
    jack_hole_radius,
    layout,
    usb_c_opening,
    with_bosses,
)
from case.board import HOLES, HatBoard, read_board
from case.buttonwall import Seat, cut_button_wall, seat
from case.finish import base_vents

FAR = 1000.0  # past every part, for the open sides of a section


@dataclass(frozen=True)
class Outline:
    """The base's walls, besides the back wall's (`BackWall`) and the left wall's (`Seat`)."""

    front_outer_y: float
    front_inner_y: float
    right_inner_x: float


@dataclass(frozen=True)
class LidScrew:
    x: float
    y: float
    lug: bool  # a lug outside a side wall, rather than a column in a front corner


def outline(w: BackWall) -> Outline:
    front_inner = -d.CLEARANCE - d.FRONT_ROOM
    return Outline(front_outer_y=front_inner - d.WALL, front_inner_y=front_inner, right_inner_x=w.x1 - d.WALL)


def counterbore_radius() -> float:
    return p.M3_HEAD_DIAMETER / 2 + d.CLEARANCE


def column_radius() -> float:
    return counterbore_radius() + d.WALL


def lid_screws(w: BackWall, s: Seat) -> list[LidScrew]:
    """Where the four lid screws go up: each counterbore keeps `LID_SCREW_SKIN` from the inside."""
    o = outline(w)
    k = d.LID_SCREW_SKIN + counterbore_radius()
    back_y = w.outer_y - column_radius()  # the lugs end flush with the back face
    # The front two stand far enough back that the lid's insert holes above them keep
    # `LID_INSERT_WALL` of plastic from the display face, which leans back over them (case.lid).
    over = d.INSERT_HOLE_DEPTH * math.tan(math.radians(d.DISPLAY_TILT_DEGREES))
    front_y = max(o.front_inner_y + k, o.front_outer_y + over + d.INSERT_HOLE_DIAMETER / 2 + d.LID_INSERT_WALL)
    return [
        LidScrew(s.inner_x + k, front_y, lug=False),
        LidScrew(o.right_inner_x - k, front_y, lug=False),
        LidScrew(s.inner_x - k, back_y, lug=True),
        LidScrew(o.right_inner_x + k, back_y, lug=True),
    ]


def feet(board: HatBoard, w: BackWall, s: Seat) -> list[tuple[float, float]]:
    """The four feet's centres, `FOOT_INSET` in from the front and back faces. Along x each left foot
    stands as far out as the hole beside it allows (H3's countersink at the back, the front-left lid
    screw's column at the front), `FOOT_GAP` clear of it; each right foot mirrors it about the case's
    middle."""
    o = outline(w)
    r = p.FOOT_DIAMETER / 2 + d.CLEARANCE
    countersink = p.M25_HEAD_DIAMETER / 2 + d.CLEARANCE  # its radius on the bottom face
    column = lid_screws(w, s)[0]
    back = board.holes["H3"][0] + countersink + r + d.FOOT_GAP
    front = column.x + counterbore_radius() + d.LID_SCREW_SKIN + r + d.FOOT_GAP
    front_y, back_y = o.front_outer_y + d.FOOT_INSET, w.outer_y - d.FOOT_INSET
    mirror = w.x0 + w.x1
    return [(front, front_y), (mirror - front, front_y), (back, back_y), (mirror - back, back_y)]


def _z_cylinder(x, y, r, z0, z1) -> cq.Workplane:
    return cq.Workplane(cq.Solid.makeCylinder(r, z1 - z0, cq.Vector(x, y, z0)))


def base(board: HatBoard | None = None) -> cq.Workplane:
    board = board or read_board()
    w = layout(board)
    s = seat(board)
    if s.inner_x > -d.CLEARANCE:
        raise ValueError(f"the wall's inner face, x {s.inner_x:.2f}, would not clear the boards' edge")
    o = outline(w)
    screws = lid_screws(w, s)
    zb, zt = w.floor_bottom_z, w.split_z

    piece = box(w.x0, o.front_outer_y, zb, w.x1, w.outer_y, zt)
    for sc in screws:
        if sc.lug:
            piece = piece.union(_z_cylinder(sc.x, sc.y, column_radius(), zb, zt))
    piece = piece.cut(box(s.inner_x, o.front_inner_y, w.floor_top_z, o.right_inner_x, w.inner_y, zt + 1))
    for sc in screws:
        if not sc.lug:
            # The column, and a web joining it to the front wall.
            r = column_radius()
            piece = piece.union(_z_cylinder(sc.x, sc.y, r, zb, zt))
            piece = piece.union(box(sc.x - r, o.front_inner_y - 0.1, zb, sc.x + r, sc.y, zt))
    piece = with_bosses(piece, board, w, HOLES)

    piece = cut_back_wall(piece, board, w)
    piece = cut_button_wall(piece, w, s)
    for vent in base_vents(board):
        piece = piece.cut(vent.solid())

    for sc in screws:
        piece = piece.cut(_z_cylinder(sc.x, sc.y, counterbore_radius(), zb - 1, zt - d.LID_SCREW_WEB))
        piece = piece.cut(_z_cylinder(sc.x, sc.y, p.M3_CLEARANCE_DIAMETER / 2, zb - 1, zt + 1))
    for x, y in feet(board, w, s):
        piece = piece.cut(_z_cylinder(x, y, p.FOOT_DIAMETER / 2 + d.CLEARANCE, zb - 1, zb + d.FOOT_RECESS_DEPTH))
    return piece


def back_wall_section(board: HatBoard) -> tuple[float, float, float, float]:
    """(x0, y0, x1, y1) of the back-wall test piece: the base behind a line 7.5 mm in front of H3
    and H4, across its whole width."""
    w = layout(board)
    return -FAR, w.strip_y0, FAR, FAR


def button_wall_section(board: HatBoard) -> tuple[float, float, float, float]:
    """(x0, y0, x1, y1) of the button-wall test piece: the base's left end, from 7.5 mm in front of
    H1 to the back. It ends between the USB-C opening and the second jack's hole, so it cuts neither."""
    jacks = sorted(j.axis_x for j in board.jacks.values())
    x1 = (usb_c_opening()[2] + jacks[1] - jack_hole_radius()) / 2
    return -FAR, board.holes["H1"][1] - FLOOR_STRIP_BEYOND_HOLES, x1, FAR


def _section(board: HatBoard | None, bounds) -> cq.Workplane:
    board = board or read_board()
    x0, y0, x1, y1 = bounds(board)
    return base(board).intersect(box(x0, y0, -FAR, x1, y1, FAR))


def back_wall_test_piece(board: HatBoard | None = None) -> cq.Workplane:
    return _section(board, back_wall_section)


def button_wall_test_piece(board: HatBoard | None = None) -> cq.Workplane:
    return _section(board, button_wall_section)
