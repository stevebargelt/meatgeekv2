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
# display's lower edge and its cable need the space. The lid (#538) sizes it for the largest profile;
# until then it is this guess, with the two front lid screws standing in it.
FRONT_ROOM = 20.0
# The lid screws' columns: a counterbore from below for the head, and this much plastic left on top
# for the screw to pull on. An M3 x 8 mm screw then reaches 5 mm into the lid: past its 4 mm insert.
LID_SCREW_WEB = 3.0
LID_SCREW_SKIN = 1.2  # plastic between a counterbore and the inside of the case: three perimeters
FOOT_RECESS_DEPTH = 1.0  # locates each 10 mm foot; a foot is about 2.5 mm thick, so it still stands proud
FOOT_INSET = 8.0  # each foot's centre, in from the front or back face
FOOT_GAP = 0.5  # from a foot's recess to the nearest screw hole on the bottom

PRINT_BED = (250.0, 210.0, 210.0)  # Prusa MK3S+: x, y, z
