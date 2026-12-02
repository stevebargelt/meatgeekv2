"""The case's own design choices (#534): named defaults, not datasheet numbers (those are in `case.parts`)."""

from __future__ import annotations

WALL = 2.4  # six 0.4 mm perimeters
FLOOR = 2.4
CLEARANCE = 0.3  # around boards, ports and modules
LETTERING_DEPTH = 0.6
MAX_OVERHANG_DEGREES = 45.0

# The gap between the Pi 4's underside parts and the base floor, so the floor never presses on them
# (the Pi 4 rev 13a can carry a second RAM chip underneath).
UNDERSIDE_GAP = 1.0
BOSS_DIAMETER = 6.0  # the Pi 4's 6 mm keep-out pad around each M2.5 hole
# Pockets for the Pi 4's covered ports reach this far into the wall at least, so a port a little
# off its drawn position still clears; the rest of the wall stays shut.
POCKET_MIN_DEPTH = 1.0

# The captive button cap (#536), on SW1's plunger axis in the left wall.
BUTTON_HOLE_DIAMETER = 4.2  # leaves 0.85 mm of wall above the hole, under the split
BUTTON_SLIDE = 0.2  # radial gap between the cap's shaft and its hole
BUTTON_FLANGE_DIAMETER = 6.4  # 1.1 mm of shoulder all round the hole; clears the HAT's top
BUTTON_FLANGE_THICKNESS = 1.0
BUTTON_REST_GAP = 0.5  # at rest, from the cap to the plunger's tip
BUTTON_CAP_RECESS = 1.0  # the cap's outer face below the wall's outer surface: no press by brushing past
MICRO_SD_POCKET_MARGIN = 2.0  # each side of the card along the edge, for the card's estimated place

# The base (#537).
# Room inside the front wall, in front of the boards: the display face leans back over it, and the
# display's lower edge needs the space; the two front lid screws stand in it. The lid's tests check
# the largest profile (the 20x4 LCD) clears the stack with this room.
FRONT_ROOM = 20.0

# The lid (#538).
DISPLAY_TILT_DEGREES = 40.0  # the display face leans back this far from vertical
TOP = 2.4  # the lid's top
# The face is thick enough to hold the plate's heat-set inserts in front of the plate: the plate
# seats in a rebate in its inside, and the skin in front of the rebate takes a 4 mm insert with
# plastic to spare in front of it.
FACE_SKIN = 6.0
PLATE_THICKNESS = 3.0
INSERT_HOLE_DIAMETER = 4.0  # an M3 x 4 mm heat-set insert's usual hole (its knurl is about 4.6)
INSERT_HOLE_DEPTH = 5.5  # past the insert, and past the tip of the lid screw (5 mm into the lid)
# The plate's inserts go into the skin from the rebate and leave this much of the skin whole in front
# of their holes, so pressing a hot insert in doesn't bulge the display face: three 0.4 mm perimeters
# and more. The hole is still past the 4 mm insert and the M3 x 6 mm screw's 3 mm past the plate.
FACE_INSERT_FRONT = 1.5
FACE_INSERT_HOLE_DEPTH = FACE_SKIN - FACE_INSERT_FRONT
LID_BOSS_HEIGHT = 8.0  # the bosses round the lid screws' inserts, above the split
# Plastic round a lid insert's hole, up its whole depth: three perimeters, the display face's included.
# The face leans back over the front two, and the plate's rebate is just behind them.
LID_INSERT_WALL = 1.2
# The plate: as wide as the widest display board, and taller by this much above and below it, where
# its four M3 screws go, each this far in from the plate's top and bottom edges, and this far plus
# the screw head's radius in from its sides (case.lid.plate_screws).
PLATE_SCREW_BAND = 7.0
PLATE_SCREW_INSET = 3.5
PLATE_REBATE_FROM_SPLIT = 10.0  # up the face from the split: clear of the front lid screws' inserts
PLATE_REBATE_TOP_MARGIN = 4.0  # face above the rebate, below the top
OPENING_MARGIN = 1.0  # the lid's opening round the largest plate window, each side
# The posts on the plate's back that hold the display board off the bezel: 5 mm stays inside the
# board's edge round a hole 2.5 mm in.
DISPLAY_POST_DIAMETER = 5.0
CABLE_ROOM = 2.0  # past the display cable's plug, for the cable to turn down toward the HAT
CABLE_DIAMETER = 2.0  # a 4-wire Dupont cable, taken as a round bundle for the path test
# Printed top down, the lower edges of the lid's opening and rebate would face down at 90 - tilt
# degrees from vertical; each leans back into the lid this much further, so it stays within
# MAX_OVERHANG_DEGREES with a margin.
EDGE_LEAN_MARGIN_DEGREES = 5.0
# The lid screws' columns: a counterbore from below for the head, and this much plastic left on top
# for the screw to pull on. An M3 x 8 mm screw then reaches 5 mm into the lid: past its 4 mm insert.
LID_SCREW_WEB = 3.0
LID_SCREW_SKIN = 1.2  # plastic between a counterbore and the inside of the case: three perimeters
FOOT_RECESS_DEPTH = 1.0  # locates each 10 mm foot; a foot is about 2.5 mm thick, so it still stands proud
FOOT_INSET = 8.0  # each foot's centre, in from the front or back face
FOOT_GAP = 0.5  # from a foot's recess to the nearest screw hole on the bottom

# Vents and lettering (#539).
# Each vent slot runs through its wall sloping down toward the outside, this steep: its roof then leans
# no more than MAX_OVERHANG_DEGREES from vertical, with a margin, both in the base (printed as
# assembled) and in the lid (printed top down, where the slot's floor becomes its roof).
VENT_SLOPE_DEGREES = MAX_OVERHANG_DEGREES + 5.0
# A slot's height, up a wall face. Less than the drop across a 2.4 mm wall (2.4 x tan 50 = 2.9 mm), so
# no level line passes straight through: wind-blown rain meets the slot's floor.
VENT_SLOT_HEIGHT = 2.0
VENT_SLOT_LENGTH = 10.0  # along the wall
VENT_RIB = 3.0  # the wall left between two slots
VENT_KEEP_OUT = 2.0  # from a slot to the button hole, the microSD pocket, a lid screw's column or a test piece's edge
VENT_CEILING_GAP = 1.0  # the lid's back vents: from their inside mouth's top to the inside of the lid's top
# Lettering: pressed LETTERING_DEPTH into the wall, measured square to it. The Port labels on the back
# wall lean down into it this far from square, so printed top down no letter's roof overhangs past 45
# degrees; the wordmark on the sloped face goes straight down into it, so its walls print vertical.
LETTERING_LEAN_DEGREES = MAX_OVERHANG_DEGREES + 5.0
LETTERING_FONT = "DejaVu Sans"  # bold; OCCT takes a close one where it is not installed
# The Port labels read upward, one per jack: five 10 mm apart leave no room to read across.
LABEL_SIZE = 5.0
LABEL_GAP = 2.0  # from the jack hole's top to the label's first letter
WORDMARK = "MeatGeek"
WORDMARK_SIZE = 9.0

PRINT_BED = (250.0, 210.0, 210.0)  # Prusa MK3S+: x, y, z

# The clips (#540) that hold a display whose panel covers its holes against the plate: each a bar
# lying on the board's back, from round its post beside the board's edge to this far past the board's
# hole, over the corner the board keeps free round it. The M2.5 screw cuts its own thread in the
# post's pilot hole.
CLIP_THICKNESS = 2.0
CLIP_WIDTH = 5.0
CLIP_REACH = 1.5
CLIP_PILOT_DIAMETER = 2.2
