"""Reads the HAT's committed board file into the case's frame, with the HAT's own s-expression reader.

The frame is the HAT board frame (#534): the origin at the outline's top-left corner, x to the right
(toward the Pi 4's USB/Ethernet end), y toward the jack edge, z up from the Pi 4's top surface.
The board file gives x and y; z comes from the stack heights in `case.parts`.
No KiCad is needed: the file is plain text.
"""

from __future__ import annotations

import math
import sys
from dataclasses import dataclass
from pathlib import Path

HAT = Path(__file__).resolve().parents[2] / "hat"
BOARD_FILE = HAT / "kicad" / "meatgeek-hat.kicad_pcb"

sys.path.insert(0, str(HAT))
from hat.sexpr import child, children, parse, value  # noqa: E402

HOLES = ("H1", "H2", "H3", "H4")
JACKS = ("J2", "J3", "J4", "J5", "J6")
PARTS = ("SW1", "J1", "J8", "J9", "D6")

Box = tuple[float, float, float, float]  # x0, y0, x1, y1


@dataclass(frozen=True)
class Footprint:
    ref: str
    value: str
    x: float
    y: float
    rotation: float
    fab: Box | None  # the footprint's drawing on its Fab layer: the part's body
    courtyard: Box | None


@dataclass(frozen=True)
class Jack:
    """A Port jack, from the nose drawn on its Fab layer: the narrow end that reaches past the edge."""

    ref: str
    label: str
    axis_x: float
    nose_tip_y: float  # the nose's far end, past the HAT's jack edge
    nose_width: float


@dataclass(frozen=True)
class HatBoard:
    width: float
    height: float
    thickness: float  # the board file's (general (thickness ...))
    holes: dict[str, tuple[float, float]]
    jacks: dict[str, Jack]
    parts: dict[str, Footprint]


def _nums(node, name):
    c = child(node, name)
    return [float(v) for v in c[1:] if _is_num(v)] if c else []


def _is_num(v):
    try:
        float(v)
        return True
    except (TypeError, ValueError):
        return False


def _props(fp):
    return {p[1]: p[2] for p in children(fp, "property")}


def _local_points(fp, layer):
    """Every point of the footprint's drawings on `layer`, in footprint coordinates."""
    pts = []
    for g in children(fp, "fp_line") + children(fp, "fp_rect") + children(fp, "fp_arc"):
        if value(g, "layer") == layer:
            for key in ("start", "mid", "end"):
                p = _nums(g, key)
                if p:
                    pts.append((p[0], p[1]))
    for g in children(fp, "fp_circle"):
        if value(g, "layer") == layer:
            (cx, cy), (ex, ey) = _nums(g, "center"), _nums(g, "end")
            r = math.hypot(ex - cx, ey - cy)
            pts += [(cx - r, cy - r), (cx + r, cy + r)]
    for g in children(fp, "fp_poly"):
        if value(g, "layer") == layer:
            pts += [(float(xy[1]), float(xy[2])) for xy in children(child(g, "pts"), "xy")]
    return pts


def _box(pts) -> Box:
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    return min(xs), min(ys), max(xs), max(ys)


class _Reader:
    def __init__(self, text: str):
        self.tree = parse(text)
        edges = [g for g in children(self.tree, "gr_rect") + children(self.tree, "gr_line")
                 + children(self.tree, "gr_arc") if value(g, "layer") == "Edge.Cuts"]
        if not edges:
            raise ValueError("the board file has no Edge.Cuts outline")
        x0, y0, x1, y1 = _box([tuple(_nums(g, k)[:2]) for g in edges for k in ("start", "mid", "end")
                               if _nums(g, k)])
        self.ox, self.oy = x0, y0
        self.size = (x1 - x0, y1 - y0)
        self.footprints = {_props(fp)["Reference"]: fp for fp in children(self.tree, "footprint")}

    def footprint(self, ref) -> Footprint:
        fp = self.footprints.get(ref)
        if fp is None:
            raise KeyError(f"{ref} is not on the board")
        x, y, *rot = _nums(fp, "at")
        rotation = rot[0] if rot else 0.0
        return Footprint(ref, _props(fp)["Value"], x - self.ox, y - self.oy, rotation,
                         self._extent(fp, "Fab"), self._extent(fp, "CrtYd"))

    def board_points(self, fp, layer_suffix):
        x, y, *rot = _nums(fp, "at")
        a = math.radians(rot[0] if rot else 0.0)
        side = "B." if value(fp, "layer") == "B.Cu" else "F."
        out = []
        for px, py in _local_points(fp, side + layer_suffix):
            # KiCad rotates footprints counter-clockwise on screen, with y pointing down.
            bx = x + px * math.cos(a) + py * math.sin(a)
            by = y - px * math.sin(a) + py * math.cos(a)
            out.append((bx - self.ox, by - self.oy))
        return out

    def _extent(self, fp, layer_suffix) -> Box | None:
        pts = self.board_points(fp, layer_suffix)
        return _box(pts) if pts else None

    def jack(self, ref) -> Jack:
        fp = self.footprints[ref]
        pts = self.board_points(fp, "Fab")
        tip = max(p[1] for p in pts)
        at_tip = [p[0] for p in pts if abs(p[1] - tip) < 1e-6]
        return Jack(ref, _props(fp)["Value"], (min(at_tip) + max(at_tip)) / 2, tip,
                    max(at_tip) - min(at_tip))


def read_board(path: Path = BOARD_FILE) -> HatBoard:
    r = _Reader(Path(path).read_text())
    holes = {}
    for ref in HOLES:
        f = r.footprint(ref)
        holes[ref] = (round(f.x, 4), round(f.y, 4))
    return HatBoard(
        width=r.size[0],
        height=r.size[1],
        thickness=float(value(child(r.tree, "general"), "thickness")),
        holes=holes,
        jacks={ref: r.jack(ref) for ref in JACKS},
        parts={ref: r.footprint(ref) for ref in PARTS + JACKS},
    )
