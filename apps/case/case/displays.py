"""Display profiles (#538): each display module the case takes, as one data entry.

A profile is the module alone, in its own board coordinates: the origin at the board's top-left
corner seen from the front, x to the right, y down, depth measured back from the board's back face.
`case.lid` places the module behind the lid's sloped face and generates its front plate from it, so
adding a display means adding a profile here and no case code.

The lid's opening and the room inside are sized for the largest profile (`case.lid`).
"""

from __future__ import annotations

from dataclasses import dataclass

from case import parts as p

Box = tuple[float, float, float, float]  # x0, y0, x1, y1 on the board


@dataclass(frozen=True)
class Display:
    name: str  # the plate's file name: plate-<name>
    title: str
    source: str
    confirmed: bool  # False until a test print of its plate has checked the numbers
    board: tuple[float, float]  # width (x), height (y)
    corner_radius: float
    board_thickness: float
    active_area: Box  # the pixels; the plate's window must show all of it
    viewing_area: Box  # the window in the plate: the glass the bezel leaves open, around the active area
    bezel: Box  # the frame round the glass, in front of the board; its front lies on the plate's back
    front_height: float  # the bezel and glass in front of the board, from the board's front face
    hole_diameter: float
    holes: tuple[tuple[float, float], ...]
    rear_depth: float  # the parts on the board's back, everywhere behind it
    depth: float  # the deepest point behind the board: its backpack or connector
    backpack: Box  # where that deepest part sits on the board
    plug: tuple[Box, float, float]  # the cable's plug on its connector: on the board, and depth from-to
    cable_exit: tuple[float, float, float]  # where the cable leaves the plug: x, y on the board, depth
    header: str  # the HAT header the cable goes to
    cable: str


def _box(x, y, w, h) -> Box:
    return x, y, x + w, y + h


def _centred(board: tuple[float, float], w: float, h: float) -> Box:
    return _box((board[0] - w) / 2, (board[1] - h) / 2, w, h)


# --- 20x4 character LCD, Tinsharp TC2004A-01, with a PCF8574 I2C backpack ----------------------------
# https://cdn-shop.adafruit.com/datasheets/TC2004A-01.pdf, and #534's profile table.
_LCD_BOARD = (98.0, 60.0)
# The backpack is a common PCF8574 module (about 41.5 x 19.3 mm, no datasheet), soldered to the LCD's
# 16-pin header along the board's top edge; its 4-pin I2C header is at its left end, pins pointing
# left, and a 14 mm Dupont housing on them reaches past the LCD board's left edge. Estimates.
_BACKPACK = _box(8.0, 0.5, 41.5, 19.3)
_PLUG_Y = 11.5  # the 4-pin row's centre
_PLUG_WIDTH = 4 * 2.54
LCD_2004 = Display(
    name="lcd-2004",
    title="20x4 LCD (TC2004A-01) with a PCF8574 backpack",
    source="Tinsharp TC2004A-01 datasheet; backpack and plug estimated (#534)",
    confirmed=True,
    board=_LCD_BOARD,
    corner_radius=0.0,  # a square-cornered PCB
    board_thickness=1.6,
    # Centred on the board, as the datasheet's centre lines draw them (bezel 97.0 x 39.5).
    active_area=_centred(_LCD_BOARD, 70.4, 20.8),
    viewing_area=_centred(_LCD_BOARD, 76.0, 26.0),
    bezel=_centred(_LCD_BOARD, 97.0, 39.5),
    # The module is 14.0 deep from the bezel's front to the back of its rear parts; with the 1.6 mm
    # board and an estimated 2.0 mm of rear parts (the driver chips under epoxy), the bezel is 10.4.
    front_height=14.0 - 1.6 - 2.0,
    hole_diameter=3.0,
    holes=((2.5, 2.5), (95.5, 2.5), (2.5, 57.5), (95.5, 57.5)),  # 93.0 x 55.0 apart
    rear_depth=2.0,
    depth=12.0,  # "about 12" for the backpack (#534)
    backpack=_BACKPACK,
    plug=(_box(_BACKPACK[0] - 14.0, _PLUG_Y - _PLUG_WIDTH / 2, 14.0, _PLUG_WIDTH), 3.0, 5.54),
    cable_exit=(_BACKPACK[0] - 14.0, _PLUG_Y, 4.27),
    header="J8",
    cable="a straight 10 cm 4-wire female-to-female Dupont cable, GND to GND through to SCL to SCL",
)

PROFILES: dict[str, Display] = {pr.name: pr for pr in (LCD_2004,)}


def envelope(profile: Display) -> Box:
    """The module's whole outline seen from the front: its board, the plug past its edge, and the nuts
    behind its holes, which reach past the board's edge when a hole is close to it."""
    (px0, py0, px1, py1), _, _ = profile.plug
    w, h = profile.board
    r = p.M25_NUT_CORNER_RADIUS
    nx0 = min(x for x, _ in profile.holes) - r
    ny0 = min(y for _, y in profile.holes) - r
    nx1 = max(x for x, _ in profile.holes) + r
    ny1 = max(y for _, y in profile.holes) + r
    return min(0.0, px0, nx0), min(0.0, py0, ny0), max(w, px1, nx1), max(h, py1, ny1)
