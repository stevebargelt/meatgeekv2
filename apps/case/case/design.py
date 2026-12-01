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

PRINT_BED = (250.0, 210.0, 210.0)  # Prusa MK3S+: x, y, z
