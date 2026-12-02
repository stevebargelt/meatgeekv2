"""The lid (#538), the front plate each display profile generates, and the display module as solids.

The lid closes onto the base at the split (the jacks' axis): it carries the upper halves of the five
jack holes, four bosses with M3 heat-set inserts over the base's lid screws, and the display face,
leaning back `DISPLAY_TILT_DEGREES` from vertical. The face is `FACE_SKIN + PLATE_THICKNESS` thick:
a rebate in its inside takes the plate, the skin in front of the rebate has the display opening and
four M3 inserts that hold the plate, and the wordmark below the opening. The back wall carries the
Port labels above the jacks and the vent slots high under the top (`case.finish`). The plate goes in
from inside, held by four M3 screws; the display hangs on posts on its back, held by M2.5 screws and
nuts, its bezel against the plate, or, when its glass covers its holes, by clips on posts beside its
board (`case.displays`).

The opening, the rebate and the room inside are sized for the largest profile, so every plate fits
the same lid. Everything is built in its assembled position in the HAT board frame (see
`case.board`); `case.build` lays each part on the print bed.

The face has its own frame: u along x, v up the face from the split along the slope, n out of the
face. `Face.place` takes a solid built in (u, v, n) to the board frame.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import cadquery as cq

from case import design as d
from case import parts as p
from case.backwall import BackWall, jack_hole_radius, layout
from case.base import column_radius, lid_screws, outline
from case.board import HatBoard, read_board
from case.buttonwall import seat
from case.displays import PROFILES, Display, clip_boxes, clip_posts, envelope
from case.finish import label_cutters, lid_vents, wordmark_cutter

FAR = 1000.0
TIP = 0.5  # a cone's flat tip: a point would leave the STL open there
CLIP_PILOT_FRONT = 1.0  # the plate left whole in front of a clip post's pilot hole


@dataclass(frozen=True)
class Face:
    """The sloped face: from its bottom edge, on the outer surface at the split, up the slope."""

    y0: float
    z0: float
    tilt: float  # degrees from vertical
    length: float  # up the slope, to the top

    def place(self, shape: cq.Shape) -> cq.Shape:
        return shape.rotate(cq.Vector(0, 0, 0), cq.Vector(1, 0, 0), 90.0 - self.tilt).translate(
            cq.Vector(0, self.y0, self.z0))

    def point(self, u: float, v: float, n: float) -> cq.Vector:
        s, c = math.sin(math.radians(self.tilt)), math.cos(math.radians(self.tilt))
        return cq.Vector(u, self.y0 + v * s - n * c, self.z0 + v * c + n * s)

    @property
    def top_y(self) -> float:
        return self.y0 + self.length * math.sin(math.radians(self.tilt))

    @property
    def top_z(self) -> float:
        return self.z0 + self.length * math.cos(math.radians(self.tilt))


@dataclass(frozen=True)
class Layout:
    wall: BackWall
    face: Face
    inner_x0: float  # the lid's side walls' inner faces
    inner_x1: float
    plate_u: float  # the plate's centre across the face: the widest display's viewing-area centre
    plate_size: tuple[float, float]  # u, v
    plate_v0: float  # the plate's lower edge, up the face
    opening: tuple[float, float]  # u, v: the opening through the skin, centred on the plate

    @property
    def face_thickness(self) -> float:
        return d.FACE_SKIN + d.PLATE_THICKNESS

    @property
    def plate_centre(self) -> tuple[float, float]:
        return self.plate_u, self.plate_v0 + self.plate_size[1] / 2


def window_centre(profile: Display) -> tuple[float, float]:
    """The viewing area's centre on the display board: it lies on the plate's centre, under the opening."""
    x0, y0, x1, y1 = profile.viewing_area
    return (x0 + x1) / 2, (y0 + y1) / 2


def _uv_size(b) -> tuple[float, float]:
    return b[2] - b[0], b[3] - b[1]


def lid_layout(board: HatBoard) -> Layout:
    w = layout(board)
    o = outline(w)
    largest_w = max(pr.board[0] for pr in PROFILES.values())
    largest_h = max(pr.board[1] for pr in PROFILES.values())
    plate = (largest_w, largest_h + 2 * d.PLATE_SCREW_BAND)
    v0 = d.PLATE_REBATE_FROM_SPLIT + d.CLEARANCE
    length = v0 + plate[1] + d.CLEARANCE + d.PLATE_REBATE_TOP_MARGIN
    windows = [_uv_size(pr.viewing_area) for pr in PROFILES.values()]
    # The widest display stands its cable's room and the clearance in from the left wall; every
    # display's viewing area is centred on the plate where that one's is.
    widest = max(PROFILES.values(), key=lambda pr: envelope(pr)[2] - envelope(pr)[0])
    inner_x0 = w.x0 + d.WALL
    plate_u = inner_x0 + d.CLEARANCE + d.CABLE_ROOM - envelope(widest)[0] + window_centre(widest)[0]
    opening = (max(ww for ww, _ in windows) + 2 * d.OPENING_MARGIN, max(h for _, h in windows) + 2 * d.OPENING_MARGIN)
    return Layout(
        wall=w,
        face=Face(o.front_outer_y, w.split_z, d.DISPLAY_TILT_DEGREES, length),
        inner_x0=inner_x0,
        inner_x1=w.x1 - d.WALL,
        plate_u=plate_u,
        plate_size=plate,
        plate_v0=v0,
        opening=opening,
    )


def _local_box(u0, v0, n0, u1, v1, n1) -> cq.Shape:
    return cq.Solid.makeBox(u1 - u0, v1 - v0, n1 - n0, cq.Vector(u0, v0, n0))


def _n_cylinder(u, v, r, n0, n1) -> cq.Shape:
    return cq.Solid.makeCylinder(r, n1 - n0, cq.Vector(u, v, n0))


def _z_cylinder(x, y, r, z0, z1) -> cq.Shape:
    return cq.Solid.makeCylinder(r, z1 - z0, cq.Vector(x, y, z0))


def plate_screws(lay: Layout) -> list[tuple[float, float]]:
    """The four plate screws, (u, v) on the face."""
    cu, cv = lay.plate_centre
    du = lay.plate_size[0] / 2 - d.PLATE_SCREW_INSET - p.M3_HEAD_DIAMETER / 2
    dv = lay.plate_size[1] / 2 - d.PLATE_SCREW_INSET
    return [(cu + su * du, cv + sv * dv) for su in (-1, 1) for sv in (-1, 1)]


def lid(board: HatBoard | None = None) -> cq.Workplane:
    board = board or read_board()
    lay = lid_layout(board)
    w, f = lay.wall, lay.face
    zs = w.split_z
    t = lay.face_thickness

    outer = (cq.Workplane("YZ").polyline([(f.y0, zs), (w.outer_y, zs), (w.outer_y, f.top_z), (f.top_y, f.top_z)])
             .close().extrude(w.x1 - w.x0).translate((w.x0, 0, 0)).val())
    inside = cq.Solid.makeBox(lay.inner_x1 - lay.inner_x0, FAR, f.top_z - d.TOP - zs + 1,
                              cq.Vector(lay.inner_x0, w.inner_y - FAR, zs - 1))
    behind_face = f.place(_local_box(-FAR, -FAR, -FAR, FAR, FAR, -t))
    piece = outer.cut(inside.intersect(behind_face))

    screws = lid_screws(w, seat(board))
    # A boss round each insert: the back ones on the lugs outside the side walls, the front ones
    # in the corners under the face, where they merge with it and stop at its outer surface. Each
    # ends in a 45 degree cone, so the lid prints top down with no boss end hanging in the air.
    in_face = f.place(_local_box(-FAR, -FAR, -FAR, FAR, FAR, 0))
    r = column_radius()
    for sc in screws:
        top = zs + d.LID_BOSS_HEIGHT
        boss = _z_cylinder(sc.x, sc.y, r, zs, top).fuse(cq.Solid.makeCone(r, TIP, r - TIP, cq.Vector(sc.x, sc.y, top)))
        piece = piece.fuse(boss.intersect(in_face))
    for sc in screws:
        piece = piece.cut(_z_cylinder(sc.x, sc.y, d.INSERT_HOLE_DIAMETER / 2, zs - 1, zs + d.INSERT_HOLE_DEPTH))

    for jack in board.jacks.values():
        piece = piece.cut(cq.Solid.makeCylinder(jack_hole_radius(), w.outer_y - w.inner_y + 2,
                                                cq.Vector(jack.axis_x, w.inner_y - 1, zs), cq.Vector(0, 1, 0)))

    cu, cv = lay.plate_centre
    pw, ph = lay.plate_size
    c = d.CLEARANCE
    piece = piece.cut(f.place(_local_box(cu - pw / 2 - c, lay.plate_v0 - c, -t - 1,
                                         cu + pw / 2 + c, lay.plate_v0 + ph + c, -d.FACE_SKIN)))
    ow, oh = lay.opening
    piece = piece.cut(f.place(_local_box(cu - ow / 2, cv - oh / 2, -t, cu + ow / 2, cv + oh / 2, 1)))
    # The lower edges of the rebate and the opening lean back into the lid (see design).
    piece = piece.cut(f.place(_edge_lean(cu - pw / 2 - c, cu + pw / 2 + c, lay.plate_v0 - c, -d.FACE_SKIN, -t - 1)))
    piece = piece.cut(f.place(_edge_lean(cu - ow / 2, cu + ow / 2, cv - oh / 2, 0, -d.FACE_SKIN - 1)))
    for u, v in plate_screws(lay):
        piece = piece.cut(f.place(_n_cylinder(u, v, d.INSERT_HOLE_DIAMETER / 2, -d.FACE_SKIN - 1,
                                              -d.FACE_SKIN + d.FACE_INSERT_HOLE_DEPTH)))
    # The finishing details (case.finish): the vents high in the back wall, the Port labels above
    # the jacks and the wordmark below the opening.
    for vent in lid_vents(board):
        piece = piece.cut(vent.solid())
    piece = piece.cut(label_cutters(board)).cut(wordmark_cutter(board))
    return cq.Workplane().add(piece.clean())


def edge_lean_degrees() -> float:
    """How far a lower edge of the opening or rebate leans back from the face's normal."""
    return max(0.0, 90.0 - d.MAX_OVERHANG_DEGREES - d.DISPLAY_TILT_DEGREES) + d.EDGE_LEAN_MARGIN_DEGREES


def _edge_lean(u0, u1, v_edge, n_from, n_to) -> cq.Shape:
    """The wedge under a cut's lower edge, at v_edge from n_from back to n_to, that leans the edge."""
    k = (n_from - n_to) * math.tan(math.radians(edge_lean_degrees()))
    return (cq.Workplane("YZ").polyline([(v_edge, n_from), (v_edge, n_to), (v_edge - k, n_to)]).close()
            .extrude(u1 - u0).translate((u0, 0, 0)).val())


# --- The display module and its plate ----------------------------------------------------------------


def _to_face(lay: Layout, profile: Display):
    """Board coordinates (x right, y down from the top-left, seen from the front) to face (u, v)."""
    cx, cy = window_centre(profile)
    cu, cv = lay.plate_centre

    def uv(x, y):
        return cu + x - cx, cv + cy - y

    return uv


def _board_box(lay, profile, b, n0, n1) -> cq.Shape:
    uv = _to_face(lay, profile)
    u0, v1 = uv(b[0], b[1])
    u1, v0 = uv(b[2], b[3])
    return _local_box(u0, v0, n0, u1, v1, n1)


def _grow(shape: cq.Shape, c: float) -> cq.Shape:
    bb = shape.BoundingBox()
    return _local_box(bb.xmin - c, bb.ymin - c, bb.zmin - c, bb.xmax + c, bb.ymax + c, bb.zmax + c)


def board_front_n(lay: Layout, profile: Display) -> float:
    """The display board's front face, along n: its bezel's front lies on the plate's back."""
    return -lay.face_thickness - profile.front_height


def board_back_n(lay: Layout, profile: Display) -> float:
    return board_front_n(lay, profile) - profile.board_thickness


def display_module(profile: Display, board: HatBoard | None = None, clearance: float = 0.0) -> dict[str, cq.Shape]:
    """The display module in its assembled position, by part, each box grown by `clearance`: with its
    screws' nuts, or with its clips and their screws' heads."""
    lay = lid_layout(board or read_board())
    nf = board_front_n(lay, profile)
    nb = nf - profile.board_thickness
    w, h = profile.board
    local = {
        "bezel": _board_box(lay, profile, profile.bezel, nf, -lay.face_thickness),
        "board": _board_box(lay, profile, (0, 0, w, h), nb, nf),
        "backpack": _board_box(lay, profile, profile.backpack, nb - profile.depth, nb),
    }
    for i, b in enumerate(profile.rear_parts or ((0, 0, w, h),)):
        local["rear parts" + (f" {i + 1}" if i else "")] = _board_box(lay, profile, b, nb - profile.rear_depth, nb)
    plug, d0, d1 = profile.plug
    local["plug"] = _board_box(lay, profile, plug, nb - d1, nb - d0)
    if profile.mount == "clips":
        nc = nb - d.CLIP_THICKNESS
        r = p.M25_PAN_HEAD_DIAMETER / 2
        for i, (b, (x, y)) in enumerate(zip(clip_boxes(profile), clip_posts(profile), strict=True)):
            local[f"clip {i + 1}"] = _board_box(lay, profile, b, nc, nb)
            local[f"clip screw head {i + 1}"] = _board_box(lay, profile, (x - r, y - r, x + r, y + r),
                                                           nc - p.M25_PAN_HEAD_HEIGHT, nc)
    else:
        # The M2.5 screws' nuts and tails behind the board: a screw's head lies flush in the plate's front.
        tail = -d.FACE_SKIN - p.DISPLAY_SCREW_LENGTH
        r = p.M25_NUT_CORNER_RADIUS
        for i, (x, y) in enumerate(profile.holes):
            local[f"nut {i + 1}"] = _board_box(lay, profile, (x - r, y - r, x + r, y + r),
                                               min(tail, nb - p.M25_NUT_THICKNESS), nb)
    return {name: lay.face.place(_grow(s, clearance)) for name, s in local.items()}


def cable_exit(profile: Display, board: HatBoard | None = None) -> cq.Vector:
    lay = lid_layout(board or read_board())
    x, y, depth = profile.cable_exit
    u, v = _to_face(lay, profile)(x, y)
    return lay.face.point(u, v, board_front_n(lay, profile) - profile.board_thickness - depth)


def plate(profile: Display, board: HatBoard | None = None) -> cq.Workplane:
    """The profile's front plate in its assembled position, seated in the lid's rebate."""
    lay = lid_layout(board or read_board())
    uv = _to_face(lay, profile)
    cu, _ = lay.plate_centre
    pw, ph = lay.plate_size
    t = lay.face_thickness
    piece = _local_box(cu - pw / 2, lay.plate_v0, -t, cu + pw / 2, lay.plate_v0 + ph, -d.FACE_SKIN)
    if profile.mount == "clips":
        # Posts beside the board up to its back, where the clips lie, each with a blind pilot hole
        # that leaves the plate's front whole.
        nb = board_back_n(lay, profile)
        for x, y in clip_posts(profile):
            u, v = uv(x, y)
            piece = piece.fuse(_n_cylinder(u, v, d.DISPLAY_POST_DIAMETER / 2, nb, -t))
        piece = piece.cut(_board_box(lay, profile, profile.viewing_area, -t - 1, 1))
        for u, v in plate_screws(lay):
            piece = piece.cut(_n_cylinder(u, v, p.M3_CLEARANCE_DIAMETER / 2, -t - 1, 1))
        for x, y in clip_posts(profile):
            u, v = uv(x, y)
            piece = piece.cut(_n_cylinder(u, v, d.CLIP_PILOT_DIAMETER / 2, nb - 1, -d.FACE_SKIN - CLIP_PILOT_FRONT))
        return cq.Workplane().add(lay.face.place(piece.clean()))
    post_end = board_front_n(lay, profile)
    for x, y in profile.holes:
        u, v = uv(x, y)
        piece = piece.fuse(_n_cylinder(u, v, d.DISPLAY_POST_DIAMETER / 2, post_end, -t))
    piece = piece.cut(_board_box(lay, profile, profile.viewing_area, -t - 1, 1))
    for u, v in plate_screws(lay):
        piece = piece.cut(_n_cylinder(u, v, p.M3_CLEARANCE_DIAMETER / 2, -t - 1, 1))
    head_r = p.M25_HEAD_DIAMETER / 2 + d.CLEARANCE
    for x, y in profile.holes:
        u, v = uv(x, y)
        piece = piece.cut(_n_cylinder(u, v, p.M25_CLEARANCE_DIAMETER / 2, post_end - 1, 1))
        # A 90 degree countersink in the plate's front, so the head sits flush against the rebate.
        piece = piece.cut(cq.Solid.makeCone(0, head_r + 1, head_r + 1, cq.Vector(u, v, -d.FACE_SKIN - head_r)))
    return cq.Workplane().add(lay.face.place(piece.clean()))


def clip(profile: Display, index: int = 0, board: HatBoard | None = None) -> cq.Workplane:
    """One of a clipped display's clips in its assembled position: they're all alike, print four."""
    lay = lid_layout(board or read_board())
    nb = board_back_n(lay, profile)
    x, y = clip_posts(profile)[index]
    u, v = _to_face(lay, profile)(x, y)
    piece = _board_box(lay, profile, clip_boxes(profile)[index], nb - d.CLIP_THICKNESS, nb)
    piece = piece.cut(_n_cylinder(u, v, p.M25_CLEARANCE_DIAMETER / 2, nb - d.CLIP_THICKNESS - 1, nb + 1))
    return cq.Workplane().add(lay.face.place(piece.clean()))


def on_face(profile: Display, b, board: HatBoard | None = None) -> tuple[float, float, float, float]:
    """A box on the display board, (x0, y0, x1, y1), as (u0, v0, u1, v1) on the face."""
    uv = _to_face(lid_layout(board or read_board()), profile)
    u0, v1 = uv(b[0], b[1])
    u1, v0 = uv(b[2], b[3])
    return u0, v0, u1, v1


def display_holes(profile: Display, board: HatBoard | None = None) -> list[tuple[float, float]]:
    return display_holes_at(profile, profile.holes, board)


def display_holes_at(profile: Display, points, board: HatBoard | None = None) -> list[tuple[float, float]]:
    """Points on the display board, (x, y), as (u, v) on the face."""
    uv = _to_face(lid_layout(board or read_board()), profile)
    return [uv(x, y) for x, y in points]
