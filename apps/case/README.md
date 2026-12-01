# MeatGeek Device case

A 3D-printed case for the Pi 4 and the HAT (`apps/hat`), written as code with CadQuery. The full spec
is issue #534. The case reads the jack, button and mounting-hole positions from the HAT's committed
board file, so a board change moves the openings with it, and its tests fail when an opening misses
its part.

So far it has the base, the two test-fit pieces cut from it, and the button cap:

- The **base** (#537): a tray up to the split height (the jacks' axis, 19.6 mm above the Pi 4),
  108 × 83 × 27.5 mm. The Pi 4 and HAT drop straight in and screw down from underneath: four bosses
  under H1–H4 with countersunk M2.5 holes, tall enough that the Pi 4's underside parts (an estimated
  3.0 mm) clear the floor by 1 mm. Its walls:
  - **back:** the jack noses sit in U-shaped half-holes, the USB-C opening takes a cable's moulded
    plug, and the micro-HDMI ports and the audio jack sit in pockets on the inside, with no hole
    through;
  - **left:** the button cap's hole on SW1's axis, and an inside pocket that clears the microSD card;
  - **right:** closed, 3.3 mm past the Pi 4's edge: its USB-A and Ethernet stack (16.0 mm tall,
    3.0 mm past the edge) plus the 0.3 mm clearance;
  - **front:** 20 mm in front of the boards, room for the display's lower edge and its cable under
    the lid's sloped face. The lid (#538) sizes it for the largest display; 20 mm is a guess until then.

  Four counterbored holes take M3 × 8 mm screws from underneath into the lid's heat-set inserts:
  two in columns in the front corners, and two in lugs on the outside of the side walls at the back,
  where the boards leave no room inside. Each screw goes through 3 mm of plastic at the top of its
  column, so it reaches 5 mm into the lid, past the 4 mm insert. Four 1 mm recesses in the bottom
  take 10 mm silicone feet. Nothing in the stack touches the base but the bosses, which hold the Pi 4
  on its keep-out pads.
- The **back-wall test piece** (#535): a section of the base, from 7.5 mm in front of H3 and H4 to
  the back, across its whole width: the back wall, the bosses and countersunk M2.5 holes for H3 and
  H4, the ends of the side walls and the two back lid-screw lugs. The Pi 4 and HAT stack screws onto
  it the way it will onto the base, and one look shows whether the five jacks and the USB-C port line
  up. It is 108 × 15 × 27.5 mm, a short print.
- The **button-wall test piece** (#536): a section of the base, its left end, from 7.5 mm in front
  of H1 to the back, and in past the first jack's hole to just short of the second's: the left wall with the button hole and
  the microSD pocket, the bosses and countersunk M2.5 holes for H1 and H3, the corner of the back
  wall with the USB-C opening and the SMOKER jack's half-hole, and the left back lug. Inside, the
  wall stands in to 0.65 mm from the boards' edge, so the button cap's flange rests on it; the
  pocket keeps the microSD card clear and leaves 2.4 mm of wall in front of it. It is 29 × 64 ×
  27.5 mm.

Because the test pieces are sections of the base, what they show on the printer is what the base
will be; the tests check each piece is exactly the base within its bounds.
- The **button cap** (#536): a Ø3.8 mm shaft in the wall's Ø4.2 mm hole on SW1's plunger axis (y 20.0,
  4.05 mm above the HAT's top), and a Ø6.4 × 1 mm flange inside the wall. At rest the flange lies on
  the wall's inner face, the cap's outer face 1 mm below the wall's outer surface and its inner face
  0.5 mm clear of the plunger's tip. A 1 mm press drives the plunger 0.5 mm: past the PTS645's
  worst-case travel of 0.45 mm (0.25 +0.2/−0.1 mm), and still short of the switch body. It prints
  flange down.

Like `apps/hat`, this is not an Nx project.

## Build

Needs [uv](https://docs.astral.sh/uv/) (`brew install uv` on macOS). Nothing else: the scripts make
their own virtual environment, `.venv/`, with Python 3.13 and the CadQuery pinned in
`requirements.txt`. The machine's own `python3` doesn't matter; CadQuery has no wheels for macOS's
3.15, and uv downloads 3.13 when the machine lacks it.

```sh
bash apps/case/check.sh   # the tests; non-zero on any failure
bash apps/case/build.sh   # the print files
```

`build.sh` writes one STL and one 3MF per part into `apps/case/build/`, laid flat on the bed in its
print orientation:

- `base.stl`, `base.3mf`
- `back-wall-test-piece.stl`, `back-wall-test-piece.3mf`
- `button-wall-test-piece.stl`, `button-wall-test-piece.3mf`
- `button-cap.stl`, `button-cap.3mf`

`build/` is git-ignored: print files are never committed.

### Download them from CI

The `Case` workflow (`.github/workflows/case.yml`) runs `check.sh` and `build.sh` on every pull request
and push to `main` that touches `apps/case`, the HAT's board file, the HAT's s-expression reader
(`apps/hat/hat/sexpr.py`, which `case/board.py` imports) or the workflow. It isn't a required
check. To download the files:

1. Open the pull request's **Checks** tab, or the run under **Actions → Case**.
2. On the run's **Summary** page, under **Artifacts**, download `case-print-files`: a zip of every STL
   and 3MF.

Or from a terminal: `gh run download <run-id> --name case-print-files`.

To change the pinned CadQuery or ruff: edit `requirements.in`, then run
`uv pip compile --universal --python-version 3.13 requirements.in -o requirements.txt`.

## Print settings

For every part, on a Prusa MK3S+. The tests check that each part fits its 250 × 210 × 210 mm bed.

| Setting | Value |
|---|---|
| Material | Red PETG |
| Layer height | 0.2 mm |
| Walls | 2.4 mm: six 0.4 mm perimeters |
| Orientation | As exported: the flat face on the bed. For the base and the test pieces, the floor down; for the button cap, its flange |
| Supports | None |

## Buy list

For five **Devices**; the counts per **Device** are in brackets.

- 11 mm M2.5 female–female standoffs (4).
- M2.5 × 12 mm countersunk screws, ISO 10642, length head included (4). Each passes 6.4 mm of base
  and the Pi 4's 1.5 mm board, then reaches about 4 mm into its standoff. A standoff kit's usual
  M2.5 × 6 mm screws don't reach.
- M2.5 × 6 mm screws, from the standoff kit, for the HAT on top (4).
- M3 heat-set inserts, M3 × 4 mm long (8: four for the lid screws, four for the display plate).
- M3 × 8 mm socket head screws, ISO 4762 (4, for the lid).
- 10 mm stick-on silicone feet, about 2.5 mm thick (4).
- A Pi 4 heatsink no taller than 7 mm (1, on the processor): it has to fit under the HAT.
- Red PETG filament.

The lid (#538) adds the display plate's screws and the display cable to this list.

## Assemble the base

1. Stick a foot into each of the four round recesses in the bottom.
2. Stick the heatsink on the Pi 4's processor.
3. Fit the button cap in the left wall (below), then lower the Pi 4 into the base, jack edge to the
   back: its USB-A and Ethernet end goes to the closed right end, its microSD end to the button wall.
   It sits on the four bosses.
4. Stand an 11 mm standoff on each of the Pi 4's four holes. Holding them, turn the base over and
   drive the four M2.5 × 12 mm countersunk screws up through the bosses and the Pi 4 into the standoffs. The
   heads sit flush in their countersinks.
5. Lower the HAT onto the Pi 4's GPIO header and the standoffs, its jack noses into the back wall's
   half-holes, and screw it down from the top with the four M2.5 × 6 mm screws.
6. Check: each jack nose sits centred in its half-hole without touching it, a USB-C cable plugs in
   fully through its opening, and SW1 clicks when the cap is pressed.

The lid goes on with the four M3 × 8 mm screws from underneath, up through the counterbores in the
front columns and the back lugs; that's in the lid's ticket, #538.

## Check the back-wall test piece on the soldered HAT

Once the HAT is soldered (#389):

1. Screw the Pi 4 to the test piece: two M2.5 countersunk screws up through the H3 and H4 holes from
   underneath, into the 11 mm standoffs. Screw the HAT onto the standoffs, its jacks toward the wall.
2. The Pi 4 sits flat on both bosses, and nothing under it touches the floor.
3. Each jack's nose sits in its U-shaped half-hole, centred, with a small even gap all round the lower
   half, and its tip about flush with the wall's outer face. No jack touches the wall.
4. A USB-C cable plugs into the Pi 4 through its opening, fully home, moulded plug and all.
5. The micro-HDMI ports and the audio jack sit in their inside pockets without touching the wall, and
   the wall in front of them is whole.

Write down any jack or port that misses, by how much and which way, and correct the number in
`case/parts.py` (or the board file, if the HAT moved).

## Fit the button cap

The cap goes in from inside, before the stack, and the stack keeps it in:

1. Hold the button-wall test piece with its inside face up. Drop the cap's shaft into the round hole
   in the wall, flange last, until the flange lies flat on the wall's inner face. It goes in only
   this way: the flange is wider than the hole.
2. The cap slides freely in the hole, and from outside its face sits about 1 mm below the wall.
3. Screw the stack on (below) without letting the cap fall back out of the hole; the flange keeps it
   from going out through the wall.

## Check the button-wall test piece on the soldered HAT

Once the HAT is soldered (#389):

1. Fit the cap, then screw the Pi 4 to the test piece: two M2.5 countersunk screws up through the H1
   and H3 holes from underneath, into the 11 mm standoffs. Screw the HAT onto the standoffs, SW1
   toward the wall.
2. The Pi 4 sits flat on both bosses, and nothing under it touches the floor.
3. The microSD card, in its slot, clears the pocket in the wall's inside face: nothing touches its
   end. The wall covers the card, so it can't be pulled out with the stack screwed down; to change
   it, take the stack off.
4. Looking down from above (the test piece has no lid), past the HAT's edge: the cap's flange is
   centred on SW1's plunger.
5. Press the cap with a fingertip: SW1 clicks. With the Pi 4 running, `pinctrl get 5` ends in `lo`
   while it's pressed and `hi` when it's let go (GPIO5, active low, the Pi's internal pull-up).
6. Let go: the cap rests without pressing SW1. Draw a fingertip or a cloth along the wall's outside
   over the hole: SW1 doesn't click.
7. Turn the piece over, the hole facing down, and shake it gently: the cap stays in.

If SW1 doesn't click before the fingertip stops, or clicks at rest, write down which, and change
`BUTTON_REST_GAP` in `case/design.py`, or `BUTTON_TRAVEL_MAX` in `case/parts.py` if the switch's travel
is not the 0.45 mm worst case assumed.

## Layout

| Path | What it is |
|---|---|
| `case/board.py` | Reads the HAT's board file with the HAT's own s-expression reader (`apps/hat/hat/sexpr.py`; no KiCad needed): the outline, H1–H4, J1–J6, SW1, J8, J9 and D6, in the HAT board frame |
| `case/parts.py` | Every number the board file doesn't hold, each with its source (a datasheet, a standard, or #534 where it names none): the jack nose, the button plunger, the Pi 4's ports, the stack heights, the screws, inserts and feet. Numbers no official source gives are named `*_ESTIMATE` |
| `case/design.py` | The case's own defaults: 2.4 mm walls, 0.3 mm clearance, 0.6 mm lettering, 45° overhangs, the front room, the lid screws' columns, the feet's recesses, the print bed |
| `case/base.py` | The base, built in its assembled position from the back wall's and the left wall's features, and the two test pieces as sections of it |
| `case/backwall.py` | The back wall: where it sits, its jack half-holes, USB-C opening and pockets, and the bosses |
| `case/buttonwall.py` | The left wall's button hole and microSD pocket, and the button cap, in their assembled positions |
| `case/stack.py` | The **Device**'s stack as boxes, for collision tests: the Pi 4 and its ports, the standoffs, the HAT and its jacks, headers and SW1, a 7 mm heatsink and a Dupont plug on J8. Grown by the clearance, it overlaps no case part |
| `case/build.py` | Lays each part on the bed and writes its STL and 3MF |
| `case/stl.py` | Reads an STL and finds its open edges, for the watertight test |
| `tests/` | `unittest`, against the board file as committed, like the HAT's board tests |
| `venv.sh` | Makes `.venv/` with uv; `check.sh` and `build.sh` run it first |
| `requirements.in`, `requirements.txt` | The pinned CadQuery and ruff, and every package they pull in, locked for macOS and Linux |
| `ruff.toml` | The lint rules `check.sh` runs |

## The frame

Every part is modelled in the HAT board frame, so the board file's numbers need no conversion:

- the origin is at the HAT outline's top-left corner;
- x runs right, toward the Pi 4's USB and Ethernet end;
- y runs toward the jack edge (the back of the case);
- z runs up from the Pi 4's top surface. The HAT's underside is at z 11.0, its top at 12.6, and the
  jack axis, where the base and the lid split, at 19.6.

The Pi 4 and the HAT share x and y. The HAT is 0.5 mm longer at the jack edge, and the Pi 4 carries
on 20 mm past the HAT's right edge (x 65 to 85).

This frame is left-handed (seen from above, y runs down the screen as KiCad draws it), and CadQuery's
is right-handed, so a model in the board frame is the real part's mirror image. `case/build.py`
mirrors each part in y as it lays it on the bed, so the print files are the real parts;
`tests/test_back_wall.py` checks the print's handedness. Read the model itself, in the board frame,
with that in mind: its USB-C opening sits at the other end from the real one.

## Estimates to check on the first print

The official Pi 4 drawing doesn't give these; the test piece is where they get checked:

- the Pi 4's PCB thickness (1.5 mm) and its tallest underside part (3.0 mm), which set the boss height;
- the micro-HDMI receptacles' height (3.5 mm), and the audio jack nose's diameter (6.0 mm) and axis
  height (3.0 mm), which size the inside pockets;
- the microSD card's place along the Pi 4's left edge (centred at y 28.0), which places its pocket;
- the sizes of the Pi 4's port bodies (the USB-A and Ethernet block, the back-edge receptacles), which
  the stack model boxes;
- the processor lid's height above the Pi 4 (2.0 mm), which the stack model's heatsink sits on;
- SW1's travel: the PTS645 series' 0.25 +0.2/−0.1 mm, taken at its 0.45 mm worst case. The
  VL31-2's own drawing wasn't checked; the button-wall test piece is where a press shows it.
