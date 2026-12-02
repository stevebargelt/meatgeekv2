"""Every number the case needs that the HAT's board file does not hold, each with its source (#534).

All lengths are millimetres in the HAT board frame (see `case.board`): z is measured up from the
Pi 4's top surface. A number no official source gives is named `*_ESTIMATE` and says so.
"""

from __future__ import annotations

# --- Same Sky (CUI) SJ1-3533NG 3.5 mm jack, datasheet rev 1.06 ----------------------------------
# https://www.sameskydevices.com/product/resource/sj1-353xng.pdf
JACK_NOSE_DIAMETER = 6.00
JACK_NOSE_LENGTH = 4.00
JACK_NOSE_PAST_HAT_EDGE = 3.88  # its tip, past the HAT's jack edge (the board file draws the same)
JACK_AXIS_ABOVE_HAT = 7.00  # barrel axis above the HAT's top surface
JACK_BODY_TOP_ABOVE_HAT = 12.50

# --- C&K PTS645VL31-2 right-angle button ----------------------------------------------------
# C&K PTS645 series datasheet (the VL31-2 right-angle variant)
BUTTON_PLUNGER_DIAMETER = 3.5
BUTTON_AXIS_ABOVE_HAT = 4.05
BUTTON_TIP_INSIDE_LEFT_EDGE = 0.85  # the board file's Fab drawing; at y = 20.0
# The plunger stands this far proud of the switch body: the footprint's Fab drawing has the tip at
# x 0.85 and the body's front face at x 1.41 (tests/test_button_wall.py reads both off the board).
BUTTON_PLUNGER_PROUD = 0.56
# Travel: the PTS645 series' 0.25 +0.2/-0.1 mm. The VL31's own drawing could not be fetched for #536,
# so the case takes the series' worst case and the test piece confirms it (README).
BUTTON_TRAVEL = 0.25
BUTTON_TRAVEL_MAX = 0.45

# --- Raspberry Pi 4 Model B, official mechanical drawing -------------------------------------
# https://datasheets.raspberrypi.com/rpi4/raspberry-pi-4-mechanical-drawing.pdf (and its DXF)
PI_LENGTH = 85.0  # x 0 to 85: 20 mm past the HAT's right edge
PI_WIDTH = 56.0  # y 0 to 56: the HAT is 0.5 mm longer at the jack edge
PI_CORNER_RADIUS = 3.0
# Back edge (y = 56), the jack side:
PI_USB_C_X = (6.88, 15.53)
PI_USB_C_HEIGHT = 3.2
PI_USB_C_PAST_EDGE = 1.25
PI_MICRO_HDMI_X = ((22.4, 29.6), (35.9, 43.1))
PI_MICRO_HDMI_PAST_EDGE = 1.43
PI_AUDIO_X = 54.0  # the audio jack's axis: 3.5 + 7.7 + 14.8 + 13.5 + 7.0 + 7.5 along the edge
PI_AUDIO_PAST_EDGE = 2.5  # the audio jack's nose
# Right end (x = 85): USB-A pairs and Ethernet.
PI_USB_A_HEIGHT = 16.0
PI_ETHERNET_HEIGHT = 13.5
PI_RIGHT_PORTS_PAST_EDGE = 3.0
# Left end (x = 0):
PI_MICRO_SD_PAST_EDGE = 2.27
# The card is under the Pi 4's PCB, among its underside parts. A microSD card is 11 mm wide (SD
# Association physical spec); the drawing doesn't place it along the edge, so its centre is an estimate
# and the pocket around it is generous (case.design.MICRO_SD_POCKET_MARGIN).
MICRO_SD_CARD_WIDTH = 11.0
PI_MICRO_SD_CENTRE_Y_ESTIMATE = 28.0  # about the middle of the 56 mm edge
PI_PROCESSOR_LID = ((21.75, 16.0), (36.75, 31.0))  # (x0, y0), (x1, y1)
# The processor's metal lid stands about this far above the Pi 4's top; the heatsink sits on it.
PI_PROCESSOR_LID_HEIGHT_ESTIMATE = 2.0
# The right-end ports' centres along the edge, from the drawing: USB-A pairs at y 9.0 and 27.0,
# Ethernet at y 45.75. Their bodies' widths and lengths are not in it; the stack model takes them as
# one block (case.stack), from the estimates below.
PI_RIGHT_PORTS_Y_ESTIMATE = (1.5, 54.0)  # 9.0 - 7.5 to 45.75 + 8.25: each body about 15 to 16.5 mm wide
PI_RIGHT_PORTS_LENGTH_ESTIMATE = 21.5  # the Ethernet jack, the longest, from its face back over the board
# The back-edge ports' bodies reach this far in over the board from their faces (USB-C and
# micro-HDMI receptacles about 7.5 mm deep; the audio jack about 14 mm long).
PI_BACK_PORT_DEPTH_ESTIMATE = 7.5
PI_AUDIO_BODY_LENGTH_ESTIMATE = 14.0

# Not in the official drawing (#534 names these two as estimates):
PI_PCB_THICKNESS_ESTIMATE = 1.5
PI_UNDERSIDE_PARTS_ESTIMATE = 3.0  # tallest part under the Pi 4, below its PCB

# Not in the official drawing either; read off the parts' own datasheets and photos, to be checked on
# the printed test piece. Each only sizes an inside pocket, never a hole through the wall.
PI_MICRO_HDMI_HEIGHT_ESTIMATE = 3.5  # a micro-HDMI (type D) receptacle is about 3.5 mm tall
PI_AUDIO_NOSE_DIAMETER_ESTIMATE = 6.0
PI_AUDIO_AXIS_ABOVE_PI_ESTIMATE = 3.0

# --- USB-C cable plug ---------------------------------------------------------------------------
# USB Type-C Cable and Connector Specification (rev 2.x), the plug overmould's recommended maximum:
# 12.35 x 6.50 mm. The opening takes that, so a cable's moulded plug seats fully, not only its metal shell.
USB_C_OVERMOULD = (12.35, 6.50)  # width (x), height (z)

# --- The stack: Pi 4, 11 mm standoffs, HAT ------------------------------------------------------
# Raspberry Pi HAT mechanical drawing, https://github.com/raspberrypi/hats/blob/master/hat-board-mechanical.pdf:
# the 11 mm stack between the Pi and the HAT (apps/hat/README.md's standoffs).
STANDOFF_HEIGHT = 11.0
HAT_THICKNESS = 1.6  # the HAT's board file, (general (thickness 1.6)); tests/test_board.py checks they agree
HAT_UNDERSIDE_Z = STANDOFF_HEIGHT  # 11.0
HAT_TOP_Z = HAT_UNDERSIDE_Z + HAT_THICKNESS  # 12.6
# Pin height above the HAT's top: #534's stack numbers, which name no datasheet for it. The stack model
# (case.stack) stands J8 and J9 this tall.
HEADER_PINS_ABOVE_HAT = 8.34
JACK_AXIS_Z = HAT_TOP_Z + JACK_AXIS_ABOVE_HAT  # 19.6: the base/lid split
PI_UNDERSIDE_Z = -PI_PCB_THICKNESS_ESTIMATE  # -1.5
PI_UNDERSIDE_PARTS_Z = PI_UNDERSIDE_Z - PI_UNDERSIDE_PARTS_ESTIMATE  # -4.5

# An M2.5 standoff is a hex 5 mm across flats; the stack model takes the box round its corners.
STANDOFF_ACROSS_CORNERS = 5.8
# The 2.54 mm pin headers on the HAT (J8, J9): a standard header's plastic is 2.5 mm tall, and a
# standard female Dupont housing is 14 mm long. #534 has a plug on J8 for the display cable.
PIN_HEADER_PLASTIC_HEIGHT = 2.5
DUPONT_HOUSING_LENGTH = 14.0
DUPONT_HOUSING_WIDTH = 2.54  # one row
# The Pi 4 heatsink on the processor lid: #534's limit, the one the README's buy list names.
HEATSINK_MAX_HEIGHT = 7.0

# --- M2.5 countersunk screw (ISO 10642) up through the base into the standoffs ------------------
M25_CLEARANCE_DIAMETER = 2.9  # ISO 273 medium fit
M25_HEAD_DIAMETER = 5.0  # ISO 10642 dk max, 90 degree head
# Its length, head included (ISO 10642). It passes the base's floor and boss and the Pi 4's board,
# then reaches into the standoff no further than halfway, leaving the top half for the HAT's screw.
M25_SCREW_LENGTH = 12.0

# --- M3 x 8 mm socket head screw (ISO 4762) up through the base into the lid's heat-set inserts ---
M3_CLEARANCE_DIAMETER = 3.4  # ISO 273 medium fit
M3_HEAD_DIAMETER = 5.5  # ISO 4762 dk max
LID_SCREW_LENGTH = 8.0  # under the head, #534
M3_INSERT_LENGTH = 4.0  # the heat-set inserts #534 names: M3 x 4 mm long

# --- Stick-on silicone feet, #534 ---------------------------------------------------------------
FOOT_DIAMETER = 10.0

# --- The display plate's screws ---------------------------------------------------------------------
# M3 x 6 mm socket head (ISO 4762) from inside through the 3 mm plate into the lid's 4 mm inserts, and
# M2.5 countersunk (ISO 10642) through the plate's posts and the display board, with a nut behind it.
PLATE_SCREW_LENGTH = 6.0
DISPLAY_SCREW_LENGTH = 20.0  # M2.5 countersunk, head included: its head lies flush in the plate's front
M25_NUT_ACROSS_FLATS = 5.0  # ISO 4032
M25_NUT_THICKNESS = 2.0
M25_NUT_CORNER_RADIUS = M25_NUT_ACROSS_FLATS / 2 / 0.8660254037844386  # across corners / 2: a nut turns
# M2.5 x 6 mm pan head (ISO 7045) through a clip into its post's pilot hole, for a display whose panel
# covers its own holes (case.displays: "clips"). An M2.5 thread's core is about 2.0 mm (ISO 965).
CLIP_SCREW_LENGTH = 6.0  # under the head
M25_PAN_HEAD_DIAMETER = 5.0  # ISO 7045 dk max
M25_PAN_HEAD_HEIGHT = 1.7  # ISO 7045 k max
M25_CORE_DIAMETER = 2.0

# A 2 x 20 female socket, the 40-pin one on a Pi HAT's back: the standard 8.5 mm tall.
FEMALE_HEADER_HEIGHT = 8.5
