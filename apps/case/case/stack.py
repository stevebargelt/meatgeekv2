"""The Device's stack as simple solids, for collision tests (#537): the Pi 4, its ports, the standoffs,
the HAT and its tallest parts, the heatsink and the Dupont plug on J8.

Every part is a box, but the jack noses: they are round, and the case's half-holes are round round
them, so a box's corners would claim room the nose doesn't. Each is placed in the HAT board frame
(see `case.board`), from the board file where it has the part and from `case.parts` where it doesn't.

`stack(board, clearance)` grows every solid by `clearance` on every side, so "overlaps a case part by
zero volume" means "keeps the clearance from it". The one contact by design is cut out of the grown
solids: the base's bosses hold the Pi 4's underside at H1-H4, on the Pi 4's 6 mm keep-out pads.
"""

from __future__ import annotations

import cadquery as cq

from case import design as d
from case import parts as p
from case.board import HOLES, Box, HatBoard


def _box(x0, y0, z0, x1, y1, z1, c) -> cq.Shape:
    return cq.Solid.makeBox(x1 - x0 + 2 * c, y1 - y0 + 2 * c, z1 - z0 + 2 * c, cq.Vector(x0 - c, y0 - c, z0 - c))


def _on_the_hat(fab: Box, height: float, c: float, z0: float = p.HAT_TOP_Z) -> cq.Shape:
    x0, y0, x1, y1 = fab
    return _box(x0, y0, z0, x1, y1, z0 + height, c)


def stack(board: HatBoard, clearance: float = 0.0) -> dict[str, cq.Shape]:
    """Each part of the assembled stack by name, grown by `clearance`."""
    c = clearance
    out: dict[str, cq.Shape] = {}

    # The Pi 4: its board, the parts under it, and its ports.
    out["Pi 4 board"] = _box(0, 0, p.PI_UNDERSIDE_Z, p.PI_LENGTH, p.PI_WIDTH, 0, c)
    out["Pi 4 underside parts"] = _box(0, 0, p.PI_UNDERSIDE_PARTS_Z, p.PI_LENGTH, p.PI_WIDTH, p.PI_UNDERSIDE_Z, c)
    sd = p.PI_MICRO_SD_CENTRE_Y_ESTIMATE
    out["microSD card"] = _box(-p.PI_MICRO_SD_PAST_EDGE, sd - p.MICRO_SD_CARD_WIDTH / 2, p.PI_UNDERSIDE_PARTS_Z,
                               0, sd + p.MICRO_SD_CARD_WIDTH / 2, p.PI_UNDERSIDE_Z, c)
    edge, depth = p.PI_WIDTH, p.PI_BACK_PORT_DEPTH_ESTIMATE
    out["USB-C"] = _box(p.PI_USB_C_X[0], edge - depth, 0, p.PI_USB_C_X[1], edge + p.PI_USB_C_PAST_EDGE,
                        p.PI_USB_C_HEIGHT, c)
    for i, (x0, x1) in enumerate(p.PI_MICRO_HDMI_X):
        out[f"micro-HDMI {i}"] = _box(x0, edge - depth, 0, x1, edge + p.PI_MICRO_HDMI_PAST_EDGE,
                                      p.PI_MICRO_HDMI_HEIGHT_ESTIMATE, c)
    r = p.PI_AUDIO_NOSE_DIAMETER_ESTIMATE / 2
    tip = edge + p.PI_AUDIO_PAST_EDGE
    out["audio"] = _box(p.PI_AUDIO_X - r, tip - p.PI_AUDIO_BODY_LENGTH_ESTIMATE, 0, p.PI_AUDIO_X + r, tip,
                        p.PI_AUDIO_AXIS_ABOVE_PI_ESTIMATE + r, c)
    end = p.PI_LENGTH + p.PI_RIGHT_PORTS_PAST_EDGE
    y0, y1 = p.PI_RIGHT_PORTS_Y_ESTIMATE
    out["USB-A and Ethernet"] = _box(end - p.PI_RIGHT_PORTS_LENGTH_ESTIMATE, y0, 0, end, y1, p.PI_USB_A_HEIGHT, c)
    (hx0, hy0), (hx1, hy1) = p.PI_PROCESSOR_LID
    lid_top = p.PI_PROCESSOR_LID_HEIGHT_ESTIMATE
    out["processor"] = _box(hx0, hy0, 0, hx1, hy1, lid_top, c)
    out["heatsink"] = _box(hx0, hy0, lid_top, hx1, hy1, lid_top + p.HEATSINK_MAX_HEIGHT, c)

    # Between the boards: the standoffs and the GPIO header.
    s = p.STANDOFF_ACROSS_CORNERS / 2
    for ref in HOLES:
        x, y = board.holes[ref]
        out[f"standoff {ref}"] = _box(x - s, y - s, 0, x + s, y + s, p.HAT_UNDERSIDE_Z, c)
    out["GPIO header J1"] = _on_the_hat(board.parts["J1"].fab, p.HAT_UNDERSIDE_Z, c, z0=0)

    # The HAT and its tallest parts.
    out["HAT"] = _box(0, 0, p.HAT_UNDERSIDE_Z, board.width, board.height, p.HAT_TOP_Z, c)
    for jack in board.jacks.values():
        x0, y0, x1, _ = board.parts[jack.ref].fab
        nose_y = jack.nose_tip_y - p.JACK_NOSE_LENGTH
        out[f"{jack.label} body"] = _on_the_hat((x0, y0, x1, nose_y), p.JACK_BODY_TOP_ABOVE_HAT, c)
        out[f"{jack.label} nose"] = cq.Solid.makeCylinder(
            p.JACK_NOSE_DIAMETER / 2 + c, p.JACK_NOSE_LENGTH + c,
            cq.Vector(jack.axis_x, nose_y, p.JACK_AXIS_Z), cq.Vector(0, 1, 0))
    # SW1's body and plunger, its axis 4.05 mm up: as tall again above the axis.
    out["SW1"] = _on_the_hat(board.parts["SW1"].fab, 2 * p.BUTTON_AXIS_ABOVE_HAT, c)
    for ref in ("J8", "J9"):
        out[f"header {ref}"] = _on_the_hat(board.parts[ref].fab, p.HEADER_PINS_ABOVE_HAT, c)
    x0, y0, x1, y1 = board.parts["J8"].fab
    cx, w = (x0 + x1) / 2, p.DUPONT_HOUSING_WIDTH / 2
    out["Dupont plug on J8"] = _on_the_hat((cx - w, y0, cx + w, y1), p.DUPONT_HOUSING_LENGTH, c,
                                           z0=p.HAT_TOP_Z + p.PIN_HEADER_PLASTIC_HEIGHT)

    if c:
        # The bosses meet the Pi 4's underside at its holes: cut that contact out of the grown solids.
        for ref in HOLES:
            x, y = board.holes[ref]
            seat = cq.Solid.makeCylinder(d.BOSS_DIAMETER / 2 + 0.01, p.PI_UNDERSIDE_Z - p.PI_UNDERSIDE_PARTS_Z + c + 1,
                                         cq.Vector(x, y, p.PI_UNDERSIDE_PARTS_Z - c - 1))
            for name in ("Pi 4 board", "Pi 4 underside parts"):
                out[name] = out[name].cut(seat)
    return out
