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
LID_BOSS_HEIGHT = 8.0  # the bosses round the lid screws' inserts, above the split
# The plate: as wide as the widest display board, and taller by this much above and below it, where
# its four M3 screws go, each this far in from the plate's edges.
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
# The lid screws' columns: a counterbore from below for the head, and this much plastic left on top
# for the screw to pull on. An M3 x 8 mm screw then reaches 5 mm into the lid: past its 4 mm insert.
LID_SCREW_WEB = 3.0
LID_SCREW_SKIN = 1.2  # plastic between a counterbore and the inside of the case: three perimeters
FOOT_RECESS_DEPTH = 1.0  # locates each 10 mm foot; a foot is about 2.5 mm thick, so it still stands proud
FOOT_INSET = 8.0  # each foot's centre, in from the front or back face
FOOT_GAP = 0.5  # from a foot's recess to the nearest screw hole on the bottom

PRINT_BED = (250.0, 210.0, 210.0)  # Prusa MK3S+: x, y, z
