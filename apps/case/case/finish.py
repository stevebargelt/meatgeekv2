"""The finishing details (#539): vents that keep the Pi 4 cool without letting rain fall in, the Port
names pressed into the back wall above each jack, and the "MeatGeek" wordmark on the front.

Vents: slots low on the base's left and right walls draw air in, slots high on the lid's back wall
let it out; none on top. Each slot runs through its wall sloping down toward the outside, steeply
enough that its roof prints without supports in its part's print orientation. The left wall's slots
keep clear of the button hole and the microSD pocket; every slot keeps clear of the lid screws'
columns.

Lettering is pressed `LETTERING_DEPTH` into the wall. The parts are modelled in the HAT board frame,
which is the real part mirrored in y (`case.build.on_the_bed`), so each piece of lettering is laid
out in the real, right-handed frame, where it reads the right way round from outside, and mirrored
into the board frame.

`case.base` and `case.lid` cut these into their parts; everything here is in the assembled position.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import cadquery as cq

from case import design as d
from case import parts as p
from case.backwall import BackWall, jack_hole_radius, layout
from case.board import HatBoard
from case.buttonwall import micro_sd_pocket_y, seat


@dataclass(frozen=True)
class Vent:
    """One slot through a wall. `axis` is "x" for the side walls (the slot runs along y) and "y" for
    the back wall (it runs along x). Across the wall it goes from `inner` to `outer`; `out` is +1 or
    -1, the outward direction along that axis. The slot's mouth on the outer face spans `z0` to
    `z0 + VENT_SLOT_HEIGHT`; on the inner face it is `drop` higher."""

    part: str  # "base" or "lid"
    wall: str  # "left", "right" or "back"
    axis: str
    out: int
    inner: float
    outer: float
    along0: float
    along1: float
    z0: float

    @property
    def thickness(self) -> float:
        return abs(self.outer - self.inner)

    @property
    def drop(self) -> float:
        return self.thickness * math.tan(math.radians(d.VENT_SLOPE_DEGREES))

    @property
    def inner_z0(self) -> float:
        return self.z0 + self.drop

    def point(self, across: float, along: float, z: float) -> cq.Vector:
        return cq.Vector(across, along, z) if self.axis == "x" else cq.Vector(along, across, z)

    def solid(self, beyond: float = 0.5) -> cq.Shape:
        """The slot as a solid, carried on `beyond` past each face along its slope, to cut it."""
        k = beyond * math.tan(math.radians(d.VENT_SLOPE_DEGREES))
        o, i = self.outer + self.out * beyond, self.inner - self.out * beyond
        h = d.VENT_SLOT_HEIGHT
        profile = [(o, self.z0 - k), (o, self.z0 - k + h), (i, self.inner_z0 + k + h), (i, self.inner_z0 + k)]
        wire = cq.Wire.makePolygon([self.point(a, self.along0, z) for a, z in profile], close=True)
        length = self.along1 - self.along0
        return cq.Solid.extrudeLinear(cq.Face.makeFromWires(wire),
                                      cq.Vector(0, length, 0) if self.axis == "x" else cq.Vector(length, 0, 0))


def _fill(lo: float, hi: float) -> list[tuple[float, float]]:
    """As many slots as fit between lo and hi, `VENT_RIB` apart, centred in the space."""
    n = int((hi - lo + d.VENT_RIB) // (d.VENT_SLOT_LENGTH + d.VENT_RIB))
    if n <= 0:
        return []
    start = (lo + hi - (n * d.VENT_SLOT_LENGTH + (n - 1) * d.VENT_RIB)) / 2
    pitch = d.VENT_SLOT_LENGTH + d.VENT_RIB
    return [(start + i * pitch, start + i * pitch + d.VENT_SLOT_LENGTH) for i in range(n)]


def _between(lo: float, hi: float, keep_outs: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """The slots that fit in lo..hi, around the keep-outs, each `VENT_KEEP_OUT` clear of them."""
    spans, at = [], lo
    for k0, k1 in sorted(keep_outs):
        if k0 - d.VENT_KEEP_OUT > at:
            spans.append((at, k0 - d.VENT_KEEP_OUT))
        at = max(at, k1 + d.VENT_KEEP_OUT)
    if hi > at:
        spans.append((at, hi))
    return [slot for a, b in spans for slot in _fill(a, b)]


def base_vents(board: HatBoard) -> list[Vent]:
    """The slots low on the base's left and right walls: their outer mouths start at the floor's
    level inside, between the front lid screws' columns and the back-wall test piece's edge."""
    from case.base import column_radius, lid_screws, outline  # case.base cuts these vents

    w = layout(board)
    s = seat(board)
    o = outline(w)
    screws = lid_screws(w, s)
    front = max(sc.y for sc in screws if not sc.lug) + column_radius() + d.VENT_KEEP_OUT
    back = min(w.strip_y0, min(sc.y for sc in screws if sc.lug) - column_radius()) - d.VENT_KEEP_OUT
    hole = d.BUTTON_HOLE_DIAMETER / 2
    left_keep_outs = [(s.axis_y - hole, s.axis_y + hole), micro_sd_pocket_y()]
    out = []
    for wall, inner, outer, sign, keep in (("left", s.inner_x, w.x0, -1, left_keep_outs),
                                            ("right", o.right_inner_x, w.x1, 1, [])):
        for a0, a1 in _between(front, back, keep):
            out.append(Vent("base", wall, "x", sign, inner, outer, a0, a1, w.floor_top_z))
    return out


def lid_vents(board: HatBoard) -> list[Vent]:
    """The slots high on the lid's back wall: their inner mouths `VENT_CEILING_GAP` under the inside
    of the lid's top, across the width between its side walls."""
    from case.lid import lid_layout  # case.lid cuts these vents

    lay = lid_layout(board)
    w = lay.wall
    inner_top = lay.face.top_z - d.TOP - d.VENT_CEILING_GAP
    drop = (w.outer_y - w.inner_y) * math.tan(math.radians(d.VENT_SLOPE_DEGREES))
    z0 = inner_top - d.VENT_SLOT_HEIGHT - drop
    return [Vent("lid", "back", "y", 1, w.inner_y, w.outer_y, a0, a1, z0)
            for a0, a1 in _between(lay.inner_x0 + d.VENT_KEEP_OUT, lay.inner_x1 - d.VENT_KEEP_OUT, [])]


# --- Lettering ---------------------------------------------------------------------------------------


def _real(v: cq.Vector) -> cq.Vector:
    """A point or direction between the board frame and the real one: the mirror in y."""
    return cq.Vector(v.x, -v.y, v.z)


def _glyphs(text: str, size: float) -> tuple[list[cq.Face], float]:
    """The text's faces in the XY plane, reading along +x, their outline's box centred on the origin;
    and the box's length along +x."""
    solid = cq.Workplane("XY").text(text, size, 1.0, font=d.LETTERING_FONT, kind="bold").val()
    faces = [f for f in solid.Faces() if abs(f.Center().z) < 1e-6]
    bb = cq.Compound.makeCompound(faces).BoundingBox()
    shift = cq.Vector(-(bb.xmin + bb.xmax) / 2, -(bb.ymin + bb.ymax) / 2, 0)
    return [f.translate(shift) for f in faces], bb.xlen


def pressed(text: str, size: float, centre: cq.Vector, reading: cq.Vector, out: cq.Vector,
             into: cq.Vector, length: float) -> cq.Shape:
    """The cutter that presses `text` into a wall, in the board frame. `centre`, `reading` (the way
    the text reads, seen from outside) and `out` (the wall's outward normal) are in the board frame;
    the letters go `length` along `into` from the wall's surface, starting 0.5 mm outside it."""
    faces, _ = _glyphs(text, size)
    plane = cq.Plane(origin=_real(centre), xDir=_real(reading), normal=_real(out))
    direction = _real(into).normalized()
    start = direction * -(0.5 / abs(direction.dot(_real(out).normalized())))
    cutters = [cq.Solid.extrudeLinear(f.transformShape(plane.rG).translate(start),
                                      direction * (length + start.Length)) for f in faces]
    return cq.Compound.makeCompound(cutters).mirror("XZ")


@dataclass(frozen=True)
class Label:
    text: str
    x: float  # the jack's axis
    z0: float  # the first letter, at the bottom: the label reads upward


def port_labels(board: HatBoard) -> list[Label]:
    """Each jack's Port name, from the board file's labels, reading upward from just above its hole."""
    z0 = p.JACK_AXIS_Z + jack_hole_radius() + d.LABEL_GAP
    return [Label(j.label, j.axis_x, z0) for j in sorted(board.jacks.values(), key=lambda j: j.axis_x)]


def label_cutter(board: HatBoard, label: Label) -> cq.Shape:
    """The cutter for one Port label, reading upward from `label.z0` over its jack."""
    w: BackWall = layout(board)
    lean = math.radians(d.LETTERING_LEAN_DEGREES)
    # Into the wall (-y) and down: printed top down, that is up, so each letter's roof leans.
    into = cq.Vector(0, -math.cos(lean), -math.sin(lean))
    length = d.LETTERING_DEPTH / math.cos(lean)
    _, run = _glyphs(label.text, d.LABEL_SIZE)
    centre = cq.Vector(label.x, w.outer_y, label.z0 + run / 2)
    return pressed(label.text, d.LABEL_SIZE, centre, cq.Vector(0, 0, 1), cq.Vector(0, 1, 0), into, length)


def label_cutters(board: HatBoard) -> cq.Shape:
    return cq.Compound.makeCompound([label_cutter(board, label) for label in port_labels(board)])


# Seen from in front, the board frame's +x runs to the viewer's left (the frame is the real one mirrored).
READS_ACROSS_THE_FRONT = cq.Vector(-1, 0, 0)


def wordmark_centre(board: HatBoard) -> tuple[float, float]:
    """(u, v) on the face: across, the window's centre; up it, midway between the plate's lower edge
    and the opening's."""
    from case.lid import lid_layout

    lay = lid_layout(board)
    cu, cv = lay.plate_centre
    return cu, (lay.plate_v0 + cv - lay.opening[1] / 2) / 2


def wordmark_cutter(board: HatBoard, text: str = d.WORDMARK) -> cq.Shape:
    """The cutter for the wordmark, or for `text` in its place (the tests' handedness check)."""
    from case.lid import lid_layout

    f = lid_layout(board).face
    u, v = wordmark_centre(board)
    t = math.radians(f.tilt)
    out = cq.Vector(0, -math.cos(t), math.sin(t))
    # Straight down into the face: the letters' walls stand vertical however the lid lies.
    return pressed(text, d.WORDMARK_SIZE, f.point(u, v, 0), READS_ACROSS_THE_FRONT, out,
                    cq.Vector(0, 0, -1), d.LETTERING_DEPTH / math.sin(t))
