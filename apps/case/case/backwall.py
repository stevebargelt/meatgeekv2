"""The base's back wall (#535): where it sits, and the features cut into it.

The jack half-holes, the USB-C opening and the inside pockets for the covered ports, placed in the
HAT board frame (see `case.board`). `case.base` builds the base from them, and the back-wall test
piece is a section of that base.
"""

from __future__ import annotations

from dataclasses import dataclass

import cadquery as cq

from case import design as d
from case import parts as p
from case.board import HatBoard
from case.displays import PROFILES, envelope

# The test pieces' sections start this far in front of the holes they carry: H3 and H4 for the back
# wall's, H1 for the button wall's (case.base).
FLOOR_STRIP_BEYOND_HOLES = 7.5


@dataclass(frozen=True)
class BackWall:
    """Where the back wall and the base's floor sit; every later part of the base shares these.
    `strip_y0` is the front edge of the back-wall test piece's section."""

    x0: float  # outer left
    x1: float  # outer right
    inner_y: float
    outer_y: float
    floor_bottom_z: float
    floor_top_z: float
    split_z: float
    strip_y0: float


def layout(board: HatBoard) -> BackWall:
    # Inside, the case clears the Pi 4 and the ports at its ends: the microSD card on the left, the
    # USB-A and Ethernet stack on the right.
    inner_left = -p.PI_MICRO_SD_PAST_EDGE - d.CLEARANCE
    inner_right = p.PI_LENGTH + p.PI_RIGHT_PORTS_PAST_EDGE + d.CLEARANCE
    x0 = inner_left - d.WALL
    # The lid's walls stand on the base's, 2.4 mm thick, and take the widest display between them
    # (case.lid): the right end moves out for it when the Pi 4's ports need less.
    inner_right = max(inner_right, x0 + d.WALL + display_room_width())
    # The jack noses end flush with the wall's outer face.
    outer_y = max(j.nose_tip_y for j in board.jacks.values())
    floor_top = p.PI_UNDERSIDE_PARTS_Z - d.UNDERSIDE_GAP
    hole_y = min(board.holes[h][1] for h in ("H3", "H4"))
    return BackWall(
        x0=x0,
        x1=inner_right + d.WALL,
        inner_y=outer_y - d.WALL,
        outer_y=outer_y,
        floor_bottom_z=floor_top - d.FLOOR,
        floor_top_z=floor_top,
        split_z=p.JACK_AXIS_Z,
        strip_y0=hole_y - FLOOR_STRIP_BEYOND_HOLES,
    )


def display_room_width() -> float:
    """The width inside the lid's side walls: the widest display (its board and the cable's plug past
    it), the clearance each side, and room past the plug for the cable to turn down."""
    return max(envelope_width(pr) for pr in PROFILES.values()) + 2 * d.CLEARANCE + d.CABLE_ROOM


def envelope_width(profile) -> float:
    x0, _, x1, _ = envelope(profile)
    return x1 - x0


def box(x0, y0, z0, x1, y1, z1) -> cq.Workplane:
    return cq.Workplane("XY").box(x1 - x0, y1 - y0, z1 - z0, centered=False).translate((x0, y0, z0))


def _y_cylinder(x, z, radius, y0, y1) -> cq.Workplane:
    """A cylinder on an axis parallel to y, from y0 to y1."""
    return cq.Workplane(cq.Solid.makeCylinder(radius, y1 - y0, cq.Vector(x, y0, z), cq.Vector(0, 1, 0)))


def jack_hole_radius() -> float:
    return p.JACK_NOSE_DIAMETER / 2 + d.CLEARANCE


def usb_c_opening():
    """(x0, z0, x1, z1) of the USB-C opening: a plug's overmould, centred on the Pi 4's receptacle."""
    cx = sum(p.PI_USB_C_X) / 2
    cz = p.PI_USB_C_HEIGHT / 2
    half_w = p.USB_C_OVERMOULD[0] / 2 + d.CLEARANCE
    half_h = p.USB_C_OVERMOULD[1] / 2 + d.CLEARANCE
    return cx - half_w, cz - half_h, cx + half_w, cz + half_h


def covered_ports():
    """The Pi 4 ports behind the back wall that stay covered, as (name, x0, z0, x1, z1, reach_y)."""
    edge = p.PI_WIDTH
    hdmi = [(f"micro-HDMI {i}", x0, 0.0, x1, p.PI_MICRO_HDMI_HEIGHT_ESTIMATE, edge + p.PI_MICRO_HDMI_PAST_EDGE)
            for i, (x0, x1) in enumerate(p.PI_MICRO_HDMI_X)]
    r = p.PI_AUDIO_NOSE_DIAMETER_ESTIMATE / 2
    za = p.PI_AUDIO_AXIS_ABOVE_PI_ESTIMATE
    audio = ("audio", p.PI_AUDIO_X - r, za - r, p.PI_AUDIO_X + r, za + r, edge + p.PI_AUDIO_PAST_EDGE)
    return hdmi + [audio]


def pocket_depth_y(w: BackWall, reach_y: float) -> float:
    """How far into the wall a pocket goes: past the port by the clearance, and at least the minimum."""
    return max(reach_y + d.CLEARANCE, w.inner_y + d.POCKET_MIN_DEPTH)


def _screw_hole(x, y, z_bottom, z_top) -> cq.Workplane:
    """An M2.5 clearance hole with a 90 degree countersink opening at z_bottom, for a screw from below."""
    r = p.M25_CLEARANCE_DIAMETER / 2
    head_r = p.M25_HEAD_DIAMETER / 2 + d.CLEARANCE
    shaft = cq.Solid.makeCylinder(r, z_top - z_bottom + 2, cq.Vector(x, y, z_bottom - 1))
    # A 90 degree cone: as tall as it is wide in radius. It starts 1 mm below the face so the cut is clean.
    cone = cq.Solid.makeCone(head_r + 1, 0, head_r + 1, cq.Vector(x, y, z_bottom - 1))
    return cq.Workplane(shaft).union(cq.Workplane(cone))


def with_bosses(piece: cq.Workplane, board: HatBoard, w: BackWall, refs) -> cq.Workplane:
    """The piece with a boss up to the Pi 4's underside at each of the board's holes `refs`, each
    with a countersunk M2.5 hole for a screw from below."""
    for ref in refs:
        x, y = board.holes[ref]
        boss = cq.Workplane(cq.Solid.makeCylinder(d.BOSS_DIAMETER / 2, p.PI_UNDERSIDE_Z - w.floor_top_z,
                                                  cq.Vector(x, y, w.floor_top_z)))
        piece = piece.union(boss)
    for ref in refs:
        x, y = board.holes[ref]
        piece = piece.cut(_screw_hole(x, y, w.floor_bottom_z, p.PI_UNDERSIDE_Z))
    return piece


def cut_back_wall(piece: cq.Workplane, board: HatBoard, w: BackWall) -> cq.Workplane:
    """The piece with the back wall's openings and pockets cut into it."""
    # Jack holes: the lower halves of circles on each nose's axis. The wall stops at the axis, so the
    # cylinder's upper half cuts nothing; the lid carries the other half.
    for jack in board.jacks.values():
        piece = piece.cut(_y_cylinder(jack.axis_x, w.split_z, jack_hole_radius(), w.inner_y - 1, w.outer_y + 1))

    x0, z0, x1, z1 = usb_c_opening()
    piece = piece.cut(box(x0, w.inner_y - 1, z0, x1, w.outer_y + 1, z1))

    for _name, x0, z0, x1, z1, reach_y in covered_ports():
        c = d.CLEARANCE
        piece = piece.cut(box(x0 - c, w.inner_y - 1, z0 - c, x1 + c, pocket_depth_y(w, reach_y), z1 + c))
    return piece
