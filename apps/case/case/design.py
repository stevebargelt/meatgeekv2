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

PRINT_BED = (250.0, 210.0, 210.0)  # Prusa MK3S+: x, y, z
