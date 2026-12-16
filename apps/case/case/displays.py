"""Display profiles (#538): each display module the case takes, as one data entry.

A profile is the module alone, in its own board coordinates: the origin at the board's top-left
corner seen from the front, x to the right, y down, depth measured back from the board's back face.
`case.lid` places the module behind the lid's sloped face and generates its front plate from it, so
adding a display means adding a profile here and no case code.

A display mounts one of two ways (`Display.mount`):
- "screws": M2.5 countersunk screws through the plate's front, its posts and the board's holes, with
  nuts behind. It needs the posts round the board's holes clear of its glass, as the 20x4 LCD's are.
- "clips": the panel covers the board's holes (the Waveshare OLED and the e-ink), or comes too close
  to them for a post (the 2.42OLED-IIC), so nothing passes through them from the front. The plate
  has four posts beside the board's edges, and a printed clip on each post, a turn button on an M2.5
  screw, lies on the board's back over the corner round its hole and holds the panel against the plate.
  Turned off the board, the clips let the display in and out.

The lid's opening and the room inside are sized for the largest profile (`case.lid`).
"""

from __future__ import annotations

from dataclasses import dataclass, replace

from case import design as d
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
    mount: str = "screws"  # or "clips": see the module's docstring
    rear_parts: tuple[Box, ...] | None = None  # where rear_depth of parts stand; None: the whole board


def _box(x, y, w, h) -> Box:
    return x, y, x + w, y + h


def _turned(pr: Display) -> Display:
    """The profile turned 180 degrees on the plate: upside down, its image flipped back by the driver."""
    w, h = pr.board

    def b(box: Box) -> Box:
        return w - box[2], h - box[3], w - box[0], h - box[1]

    plug, d0, d1 = pr.plug
    x, y, depth = pr.cable_exit
    return replace(pr, active_area=b(pr.active_area), viewing_area=b(pr.viewing_area), bezel=b(pr.bezel),
                   holes=tuple((w - hx, h - hy) for hx, hy in pr.holes), backpack=b(pr.backpack),
                   plug=(b(plug), d0, d1), cable_exit=(w - x, h - y, depth),
                   rear_parts=None if pr.rear_parts is None else tuple(b(r) for r in pr.rear_parts))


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

# --- 2.42" SSD1309 OLED, I2C, Waveshare SKU 25742 ---------------------------------------------------
# https://files.waveshare.com/wiki/2.42inch%20OLED%20Module/2_42inch_oled_module-sku25742.pdf (#540).
# The glass panel, 60.5 x 37.0, lies on the board's front, centred across it and flush with its top,
# over all four holes: it clips. The drawing measures the viewing and active areas from the panel's
# top-left corner. Its side view gives 4.0 in front of the board and 3.0 behind; #534 reads the
# module as about 8.6 deep, with the 1.6 mm board. The 7-pin right-angle header is on the back near
# the right edge seen from the front, its pins pointing right; a 4-wire Dupont plug on its first
# four pins (13.6 mm down, 2.54 apart) reaches past the board's right edge. The header's x and the
# parts away from the corners are read off the drawing's back view, not dimensioned.
# The numbers below are the drawing's, seen from the front the right way up. The module mounts upside
# down, turned 180 degrees, so its plug is on the left, toward J8 at the HAT's left end; the driver
# turns the image back (SSD1309 segment remap and COM scan direction; luma.oled's rotate=2).
_OLED_BOARD = (61.5, 39.5)
_OLED_PANEL = _box(0.5, 0.0, 60.5, 37.0)
_OLED_PIN1_Y = 3.5 + 10.1
_OLED_HEADER_X = 48.5  # the header's plastic, from here to 51.5
_PITCH = 2.54
# Each mounting hole has a 7 x 7 mm corner free of parts on the back, where a clip lies.
_CORNER = 7.0


def _clear_corners(board: tuple[float, float]) -> tuple[Box, ...]:
    w, h = board
    return _box(0.0, _CORNER, w, h - 2 * _CORNER), _box(_CORNER, 0.0, w - 2 * _CORNER, h)


OLED_242_DRAWN = Display(
    name="oled-242",
    title='2.42" SSD1309 OLED, I2C (Waveshare SKU 25742), mounted upside down',
    source="Waveshare SKU 25742 2D drawing; the header's place estimated from its back view (#540)",
    confirmed=False,
    board=_OLED_BOARD,
    corner_radius=1.25,
    board_thickness=1.6,
    active_area=_box(_OLED_PANEL[0] + 2.75, 2.08, 55.01, 27.49),
    viewing_area=_box(_OLED_PANEL[0] + 1.75, 1.08, 57.01, 29.49),
    bezel=_OLED_PANEL,
    front_height=4.0,
    hole_diameter=2.5,
    holes=((3.0, 3.5), (58.5, 3.5), (3.0, 36.0), (58.5, 36.0)),  # 55.5 x 32.5 apart
    rear_depth=2.0,  # the SMD parts and the 6-pin 1.25 mm connector; an estimate
    depth=3.0,  # the right-angle header
    backpack=_box(_OLED_HEADER_X, _OLED_PIN1_Y - _PITCH / 2, 3.0, 7 * _PITCH),
    plug=(_box(_OLED_HEADER_X + 3.0, _OLED_PIN1_Y - _PITCH / 2, p.DUPONT_HOUSING_LENGTH, 4 * _PITCH), 0.23, 2.77),
    cable_exit=(_OLED_HEADER_X + 3.0 + p.DUPONT_HOUSING_LENGTH, _OLED_PIN1_Y + 1.5 * _PITCH, 1.5),
    header="J8",
    cable="a 10 cm 4-wire female-to-female Dupont cable with SDA and SCL crossed: the module's order is "
          "GND VCC SCL SDA and J8's is GND VCC SDA SCL",
    mount="clips",
    rear_parts=_clear_corners(_OLED_BOARD),
)
OLED_242 = _turned(OLED_242_DRAWN)

# --- 2.42" SSD1309 OLED, I2C, the generic "2.42OLED-IIC VER:1.1" module (#1011) ----------------------
# Not Waveshare's: the owner's module, measured with a ruler, no drawing. Measured: the 70 x 48 board,
# its holes 63 x 43 apart, the 62.3 x 39 glass and the 57.6 x 30 active area. Every other number is
# an estimate, marked below, and chosen to err toward room: confirmed=False until a test print.
# The header is on the board's back along its left edge seen from the front, its pins pointing left
# toward J8, so the module mounts the right way up: no turn, and the driver turns nothing.
# Why clips, not screws: centred, the glass starts 4.5 down from the top and a hole's edge ends at
# 4.0, but a screw's post (5 mm round the hole) would stand on the glass to 5.0, and with the glass
# 1 mm off centre the hole's own edge would be under it.
_IIC_BOARD = (70.0, 48.0)
_IIC_HOLES_APART = (63.0, 43.0)
_IIC_HOLE_X0 = (_IIC_BOARD[0] - _IIC_HOLES_APART[0]) / 2  # 3.5: the holes taken as centred
_IIC_HOLE_Y0 = (_IIC_BOARD[1] - _IIC_HOLES_APART[1]) / 2  # 2.5
# The glass's place on the board isn't measured: taken as centred. Its top edge has a raised hump,
# 38 to 40 wide, where the flex folds over; the plate's back is flat there, so it needs no room.
_IIC_GLASS = _centred(_IIC_BOARD, 62.3, 39.0)
# The active area's place isn't measured either: taken as centred on the glass. The window is the
# active area and 1 mm round it, so it still shows every pixel with the glass up to 1 mm off centre
# either way; it stays inside the glass (1.35 to spare each side, 3.5 above and below), so the plate's back still
# lies on the glass all round.
_IIC_ACTIVE = _centred(_IIC_BOARD, 57.6, 30.0)
_IIC_OFF_CENTRE = 1.0
# The 4-pin right-angle header: from the photo, GND (pin 1) about 20 down from the top edge, SDA about
# 28 (2.54 apart: 27.6), the pins about 2 in from the left edge. Its plastic is taken as 3.0 wide and
# 3.0 deep, from 0.5 to 3.5 in, and the Dupont housing on its pins runs left from the plastic's outer
# side, 14 long, past the board's edge. Estimates.
_IIC_PIN1_Y = 20.0
_IIC_HEADER_X = 0.5
OLED_242_IIC = Display(
    name="oled-242-iic",
    title='2.42" SSD1309 OLED, I2C (generic 2.42OLED-IIC V1.1, 70 x 48 board)',
    source="the owner's ruler measurements of the module on meatgeek-proto2; the rest estimated (#1011)",
    confirmed=False,
    board=_IIC_BOARD,
    corner_radius=0.0,  # not measured; square is the larger outline
    board_thickness=1.6,  # an estimate: the usual PCB
    active_area=_IIC_ACTIVE,
    viewing_area=(_IIC_ACTIVE[0] - _IIC_OFF_CENTRE, _IIC_ACTIVE[1] - _IIC_OFF_CENTRE,
                  _IIC_ACTIVE[2] + _IIC_OFF_CENTRE, _IIC_ACTIVE[3] + _IIC_OFF_CENTRE),
    bezel=_IIC_GLASS,
    front_height=4.0,  # an estimate: the glass and its tape, as on Waveshare's 2.42" module
    hole_diameter=3.0,  # an estimate: it looks like M3 in the photo; the clips don't use it
    holes=tuple((x, y) for y in (_IIC_HOLE_Y0, _IIC_BOARD[1] - _IIC_HOLE_Y0)
                for x in (_IIC_HOLE_X0, _IIC_BOARD[0] - _IIC_HOLE_X0)),
    rear_depth=3.0,  # an estimate: the inductor, the tallest part, 2 to 3 by eye; the top of that
    depth=3.0,  # the right-angle header's plastic, an estimate as for oled-242
    backpack=_box(_IIC_HEADER_X, _IIC_PIN1_Y - _PITCH / 2, 3.0, 4 * _PITCH),
    plug=(_box(_IIC_HEADER_X - p.DUPONT_HOUSING_LENGTH, _IIC_PIN1_Y - _PITCH / 2, p.DUPONT_HOUSING_LENGTH,
               4 * _PITCH), 0.23, 2.77),
    cable_exit=(_IIC_HEADER_X - p.DUPONT_HOUSING_LENGTH, _IIC_PIN1_Y + 1.5 * _PITCH, 1.5),
    header="J8",
    cable="a 10 cm 4-wire female-to-female Dupont cable wired by name: GND to GND, VDD to VCC, SCL to SCL, "
          "SDA to SDA (the module's order is GND VDD SCL SDA and J8's is GND VCC SDA SCL, so SDA and SCL cross)",
    mount="clips",
    # An estimate: the back's SMD parts, the inductor and the flex connector, are taken as clear of a
    # 7 x 7 mm corner round each hole, where a clip lies, as on Waveshare's module.
    rear_parts=_clear_corners(_IIC_BOARD),
)

# --- Waveshare 2.13" e-Paper HAT V4 ------------------------------------------------------------------
# https://www.waveshare.com/wiki/2.13inch_e-Paper_HAT_Manual (#540): board 65.0 x 30.2, panel 59.2 x
# 29.2, active area 48.55 x 23.71. Waveshare doesn't publish the holes; they're taken as the Pi Zero
# pattern it is sized for, 58 x 23 apart and 3.5 in from the sides. The panel covers them: it clips.
# The panel and its active area are taken as centred, and no viewing area is published: the window is
# the active area and 1 mm round it. On its back: the 40-pin female socket (8.5 mm tall) along the
# top edge, where a Pi Zero's header is, and the PH2.0 8-pin socket for the cable Waveshare ships,
# whose wires end in labelled Dupont plugs. Where the PH2.0 socket sits is an estimate.
_EINK_BOARD = (65.0, 30.2)
_EINK_PANEL = _centred(_EINK_BOARD, 59.2, 29.2)
_EINK_ACTIVE = _centred(_EINK_BOARD, 48.55, 23.71)
_EINK_PH = _box(52.0, 6.15, 6.0, 17.9)  # 8 pins 2.0 apart, along y
EINK_213 = Display(
    name="eink-213",
    title='Waveshare 2.13" e-Paper HAT V4',
    source="Waveshare's wiki; holes assumed in the Pi Zero pattern, PH2.0 socket's place estimated (#540)",
    confirmed=False,
    board=_EINK_BOARD,
    corner_radius=0.0,
    board_thickness=1.6,
    active_area=_EINK_ACTIVE,
    viewing_area=(_EINK_ACTIVE[0] - 1.0, _EINK_ACTIVE[1] - 1.0, _EINK_ACTIVE[2] + 1.0, _EINK_ACTIVE[3] + 1.0),
    bezel=_EINK_PANEL,
    front_height=1.2,  # the panel and its tape
    hole_diameter=2.5,
    holes=((3.5, 3.6), (61.5, 3.6), (3.5, 26.6), (61.5, 26.6)),
    rear_depth=2.0,
    depth=p.FEMALE_HEADER_HEIGHT,  # the 40-pin socket
    backpack=_box(7.0, 3.6 - 2.55, 51.0, 5.1),
    plug=(_EINK_PH, 2.0, 10.0),  # the PH2.0 plug in its socket, and its wires' first bend
    cable_exit=((_EINK_PH[0] + _EINK_PH[2]) / 2, (_EINK_PH[1] + _EINK_PH[3]) / 2, 10.0),
    header="J9",
    cable="Waveshare's PH2.0 8-pin cable, its Dupont ends on J9 by label: VCC, GND, DIN, CLK, CS, DC, RST, BUSY",
    mount="clips",
    rear_parts=_clear_corners(_EINK_BOARD),
)

PROFILES: dict[str, Display] = {pr.name: pr for pr in (LCD_2004, OLED_242, OLED_242_IIC, EINK_213)}


def clip_posts(profile: Display) -> list[tuple[float, float]]:
    """A clipped display's four posts, on the board (x, y), each beside the board's edge at a hole's y."""
    w, _ = profile.board
    off = d.CLEARANCE + d.DISPLAY_POST_DIAMETER / 2
    return [(-off if x < w / 2 else w + off, y) for x, y in profile.holes]


def clip_boxes(profile: Display) -> list[Box]:
    """Each clip's outline on the board, in place: from round its post to past the board's hole."""
    out = []
    half = d.CLIP_WIDTH / 2
    for (hx, hy), (px, _) in zip(profile.holes, clip_posts(profile), strict=True):
        x0, x1 = (px - half, hx + d.CLIP_REACH) if px < hx else (hx - d.CLIP_REACH, px + half)
        out.append((x0, hy - half, x1, hy + half))
    return out


def envelope(profile: Display) -> Box:
    """The module's whole outline seen from the front: its board, the plug past its edge, and the nuts
    behind its holes, which reach past the board's edge when a hole is close to it, or its clips."""
    w, h = profile.board
    if profile.mount == "clips":
        extra = clip_boxes(profile)
    else:
        r = p.M25_NUT_CORNER_RADIUS
        extra = [(x - r, y - r, x + r, y + r) for x, y in profile.holes]
    boxes = [(0.0, 0.0, w, h), profile.plug[0], *extra]
    return (min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes))
