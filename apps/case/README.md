# MeatGeek Device case

A 3D-printed case for the Pi 4 and the HAT (`apps/hat`), written as code with CadQuery. The full spec
is issue #534. The case reads the jack, button and mounting-hole positions from the HAT's committed
board file, so a board change moves the openings with it, and its tests fail when an opening misses
its part.

It has the base, the two test-fit pieces cut from it, the button cap, the lid and a front plate for
each display profile:

- The **base** (#537): a tray up to the split height (the jacks' axis, 19.6 mm above the Pi 4),
  124 × 83 × 27.5 mm, lugs included. The Pi 4 and HAT drop straight in and screw down from underneath: four bosses
  under H1–H4 with countersunk M2.5 holes, tall enough that the Pi 4's underside parts (an estimated
  3.0 mm) clear the floor by 1 mm. Its walls:
  - **back:** the jack noses sit in U-shaped half-holes, the USB-C opening takes a cable's moulded
    plug, and the micro-HDMI ports and the audio jack sit in pockets on the inside, with no hole
    through;
  - **left:** the button cap's hole on SW1's axis, an inside pocket that clears the microSD card, and
    two vent slots low down, in front of the button;
  - **right:** closed but for four vent slots low down. It clears the Pi 4's USB-A and Ethernet stack (16.0 mm tall, 3.0 mm past the
    edge) by the 0.3 mm clearance, and stands further out, 19 mm past the Pi 4's edge, because the
    lid's walls stand on the base's and the widest display (the 20×4 LCD, with its cable's plug past
    its board) has to fit between them;
  - **front:** 20 mm in front of the boards, room for the display's lower edge under the lid's sloped
    face. The lid's tests check the 20×4 LCD clears the stack with it.

  Four counterbored holes take M3 × 8 mm screws from underneath into the lid's heat-set inserts:
  two in columns in the front corners, and two in lugs on the outside of the side walls at the back,
  where the boards leave no room inside. The front screws stand 5.4 mm behind the front wall's inside,
  their columns joined to it by a web, so the lid's inserts above them keep 1.2 mm of plastic from
  its sloped face. Each screw goes through 3 mm of plastic at the top of its
  column, so it reaches 5 mm into the lid, past the 4 mm insert. Four 1 mm recesses in the bottom
  take 10 mm silicone feet. Nothing in the stack touches the base but the bosses, which hold the Pi 4
  on its keep-out pads.

- The **back-wall test piece** (#535): a section of the base, from 7.5 mm in front of H3 and H4 to
  the back, across its whole width: the back wall, the bosses and countersunk M2.5 holes for H3 and
  H4, the ends of the side walls and the two back lid-screw lugs. The Pi 4 and HAT stack screws onto
  it the way it will onto the base, and one look shows whether the five jacks and the USB-C port line
  up. It is 124 × 15 × 27.5 mm, a short print.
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
- The **lid** (#538): it closes onto the base at the split, 124 × 83 × 68 mm, the base's outline
  exactly. It carries the upper halves of the five jack holes, which make full circles with the
  base's, and four bosses with M3 heat-set inserts over the base's lid screws: two in the front
  corners, merged with the face and stopping at its outer surface, and two on the back lugs. Each
  boss ends in a 45° cone, so it prints without supports. Its front face leans back 40° from vertical
  (`DISPLAY_TILT_DEGREES` in `case/design.py`). The face is 9 mm thick: a rebate in its inside takes
  the front plate, and the 6 mm skin in front of the rebate has the display opening and four M3
  heat-set inserts that hold the plate, with 1.5 mm of skin left whole in front of each. The lower
  edges of the opening and the rebate lean back 10° into the lid, so printed top down they overhang
  no more than 45°. The top is flat and has no openings. "MeatGeek" is pressed 0.6 mm into the face
  below the display opening, and each **Port**'s name (SMOKER, FOOD 1 to FOOD 4) 0.6 mm into the
  back wall above its jack, reading upward: five jacks 10 mm apart leave no room for a name to read
  across. Eight vent slots run along the top of the back wall, under the lid's top.
- The **vents** (#539): air comes in through the slots low in the base's side walls, passes the
  Pi 4, and leaves through the slots high in the lid's back wall; there's no opening on top. Each
  slot is 10 × 2 mm and runs through its wall sloping down 50° toward the outside, so rain can't
  run in and a level line can't pass straight through. Printed as exported, each slot's roof leans
  50° from straight down, inside a 45° overhang; the Port labels lean down into the wall for the
  same reason, and the wordmark goes straight down into the face. The tests drop rain straight down
  on a 2 mm grid over the whole case and check none reaches the inside, with every display profile
  in its plate, and check that no level line passes through any slot.
- A **front plate** for each display profile (`case/displays.py`): it seats in the lid's rebate from
  inside and is held by four M3 × 6 mm screws. Its window is the display's viewing area, so it shows
  the whole active area, and the display's viewing area is centred under the lid's opening. The
  display's bezel or glass lies against the plate's back. Every plate has the same outline, so any
  plate fits the same lid. A display mounts one of two ways:
  - **screws** (the LCD): it hangs on four posts on the plate's back, held by M2.5 countersunk screws
    through the plate's front and nuts behind the display's board;
  - **clips** (the OLEDs and the e-ink, whose glass covers their own mounting holes or comes too close to
    them for a post, so no screw can pass from the front): four posts stand beside the board's edges, and on each a printed clip, a
    turn button on an M2.5 × 6 mm pan head screw, lies on the board's back over the corner round its
    hole. Turned off the board, the clips let the display in and out.

## Display profiles

Each display is one entry in `case/displays.py`: its board outline and corner radius, its active
and viewing areas and where they sit, its bezel, its mounting holes, its depth behind the board
(its backpack or connector), where its cable's plug is and which HAT header the cable goes to. The
lid's opening, rebate and room inside are sized for the largest profile, and the build writes a plate
for every one, `plate-<name>`. Adding a display means adding a profile; the tests run for every
profile.

| Profile                                                                                     | Board              | Holes                                                                                   | Viewing / active area                                                                                                                                                                        | Depth behind the board                                                              | Cable to                | Confirmed                                                                                                                                          |
| ------------------------------------------------------------------------------------------- | ------------------ | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lcd-2004`: TC2004A-01 with a PCF8574 backpack                                              | 98.0 × 60.0        | 4× Ø3.0, 93.0 × 55.0 apart                                                              | 76.0 × 26.0 / 70.4 × 20.8, centred                                                                                                                                                           | 2.0 of rear parts; 12.0 at the backpack                                             | J8, straight 4-wire     | Yes (#534's numbers)                                                                                                                               |
| `oled-242`: 2.42″ SSD1309 OLED, I2C, Waveshare SKU 25742; clips, mounted upside down        | 61.5 × 39.5, R1.25 | 4× M2.5, 55.5 × 32.5 apart, 3.0 from the sides and 3.5 from the top                     | 57.01 × 29.49 / 55.01 × 27.49, 1.75 / 1.08 and 2.75 / 2.08 in from the 60.5 × 37.0 glass's top-left                                                                                          | 3.0 at the right-angle header (4.0 in front, 8.6 in all)                            | J8, SDA and SCL crossed | No: [Waveshare's drawing](https://files.waveshare.com/wiki/2.42inch%20OLED%20Module/2_42inch_oled_module-sku25742.pdf), not yet checked on a print |
| `oled-242-iic`: 2.42″ SSD1309 OLED, I2C, generic 2.42OLED-IIC V1.1; clips, the right way up | 70.0 × 48.0        | 4×, 63.0 × 43.0 apart, centred: 3.5 from the sides and 2.5 from the top; Ø3.0 estimated | 59.6 × 32.0 / 57.6 × 30.0, centred on the 62.3 × 39.0 glass, taken as centred on the board; the window is 1 mm round the active area so it shows it all with the glass up to 1 mm off centre | 3.0 at the right-angle header and the inductor, estimated (4.0 in front, estimated) | J8, SDA and SCL crossed | No: the owner's ruler measurements (#1011), not yet checked on a print                                                                             |
| `eink-213`: Waveshare 2.13″ e-Paper HAT V4; clips                                           | 65.0 × 30.2        | assumed 4× M2.5 in the Pi Zero pattern, 58 × 23 apart; Waveshare doesn't publish them   | active area 1 mm round / 48.55 × 23.71, centred on the 59.2 × 29.2 panel                                                                                                                     | 8.5 at the 40-pin socket on its back                                                | J9, by label            | No: [Waveshare's wiki](https://www.waveshare.com/wiki/2.13inch_e-Paper_HAT_Manual), not yet checked on a print                                     |

A profile is confirmed once a test print of its plate has been checked against the real panel:
then correct its numbers in `case/displays.py` and set `confirmed=True`.

For each profile the tests check that the plate's window shows its whole active area, that the
plate overlaps no part of the display, that its mounting holes line up with the plate's (or, for a
clipped display, that each clip lines up with its post and lies on the board's back round its hole),
that the module, its clips and its cable's plug overlap neither the stack, the base nor the lid, and
that a straight path from the plug to its header (J8 or J9) is clear.

### Which plate, and its cable

| Display                          | Plate                | Clips                    | Cable                                                                                                                                                                                                                                       |
| -------------------------------- | -------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 20×4 LCD with a PCF8574 backpack | `plate-lcd-2004`     | none                     | A straight 10 cm 4-wire female-to-female Dupont cable to J8, GND to GND through to SCL to SCL                                                                                                                                               |
| 2.42″ SSD1309 OLED               | `plate-oled-242`     | four `clip-oled-242`     | A 10 cm 4-wire female-to-female Dupont cable to J8 with SDA and SCL crossed over: the module's order is GND VCC SCL SDA and J8's is GND VCC SDA SCL, so GND and VCC run straight and the module's SCL goes to J8's SCL, its SDA to J8's SDA |
| 2.42″ SSD1309 OLED, 2.42OLED-IIC | `plate-oled-242-iic` | four `clip-oled-242-iic` | A 10 cm 4-wire female-to-female Dupont cable to J8, wired by name: GND to GND, VDD to VCC, SCL to SCL, SDA to SDA. The module's order is GND VDD SCL SDA and J8's is GND VCC SDA SCL, so SDA and SCL cross                                  |
| Waveshare 2.13″ e-Paper HAT V4   | `plate-eink-213`     | four `clip-eink-213`     | The PH2.0 8-pin cable Waveshare ships with it, into the HAT's PH2.0 socket; its Dupont ends onto J9 by label (VCC, GND, DIN, CLK, CS, DC, RST, BUSY), each to the pin of the same name on J9's silkscreen                                   |

The `oled-242-iic` module clips rather than screws: centred, its glass starts 4.5 mm down from the
top edge and a hole's edge ends at 4.0, so a plate post round the hole (5 mm across) would stand on
the glass, and with the glass 1 mm off centre the hole itself would be under it.

Wire every cable by its labels, not by position, and check them against J8's or J9's silkscreen
before power: Waveshare's wiki lists the OLED's pins as VCC GND DIN CLK CS DC RES, which may not be
the order on the module in hand.

The Waveshare OLED mounts upside down from its drawing, so its header and plug sit on the left, toward J8 at
the HAT's left end; the display driver (#390) turns the image back (the SSD1309's segment remap and
COM scan direction; `rotate=2` in luma.oled). The generic 2.42OLED-IIC module's header is already on
its left edge seen from the front, so it mounts the right way up and its image needs no turn.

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
- `lid.stl`, `lid.3mf`
- `plate-lcd-2004`, `plate-oled-242`, `plate-oled-242-iic`, `plate-eink-213` (`.stl` and `.3mf`): one plate per display profile
- `clip-oled-242`, `clip-oled-242-iic`, `clip-eink-213` (`.stl` and `.3mf`): the clip for each clipped display; print four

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

| Setting      | Value                                                                                                                                                                                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Material     | Red PETG                                                                                                                                                                                                                                                  |
| Layer height | 0.2 mm                                                                                                                                                                                                                                                    |
| Walls        | 2.4 mm: six 0.4 mm perimeters                                                                                                                                                                                                                             |
| Orientation  | As exported: the flat face on the bed. For the base and the test pieces, the floor down; for the button cap, its flange; for the lid, its top (the face then rises at 40° from vertical, inside a 45° overhang); for a plate, its front; for a clip, flat |
| Supports     | None                                                                                                                                                                                                                                                      |

## Buy list

For five **Devices**; the counts per **Device** are in brackets.

- 11 mm M2.5 female–female standoffs (4).
- M2.5 × 12 mm countersunk screws, ISO 10642, length head included (4). Each passes 6.4 mm of base
  and the Pi 4's 1.5 mm board, then reaches about 4 mm into its standoff. A standoff kit's usual
  M2.5 × 6 mm screws don't reach.
- M2.5 × 6 mm screws, from the standoff kit, for the HAT on top (4).
- M3 heat-set inserts, M3 × 4 mm long (8: four for the lid screws, four for the display plate).
- M3 × 8 mm socket head screws, ISO 4762 (4, for the lid).
- M3 × 6 mm socket head screws, ISO 4762 (4, for the display plate).
- M2.5 × 20 mm countersunk screws, ISO 10642, and M2.5 nuts (4 each, for the display): each passes
  the plate's 3 mm, its 10.4 mm post and the display's 1.6 mm board, and leaves 5 mm for the nut.
- A straight 10 cm 4-wire female-to-female Dupont cable (1, for the LCD or the OLED on J8). For the
  OLED, its ends must be single-pin housings, so its SDA and SCL can cross over.
- For a clipped display (the OLED or the e-ink): M2.5 × 6 mm pan head screws, ISO 7045 (4, one per
  clip). Each passes the 2 mm clip and cuts its own thread 4 mm into its post's 2.2 mm pilot hole.
- 10 mm stick-on silicone feet, about 2.5 mm thick (4).
- A Pi 4 heatsink no taller than 7 mm (1, on the processor): it has to fit under the HAT.
- Red PETG filament.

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

The lid goes on after its inserts and the display (below).

## Fit the heat-set inserts

The lid takes eight M3 × 4 mm inserts: four in the bosses at its split, from underneath, and four in
the face's inside, at the corners of the rebate. Fit them before anything else goes into the lid.

1. Set a soldering iron to about 220 °C (PETG softens well below its printing temperature) and fit it
   with a heat-set tip, or a clean conical tip.
2. Stand the lid so the hole faces straight up: upside down on its top for the four bosses at the
   split; face down on a towel for the four in the rebate.
3. Set an insert on its hole, knurled end down, and press it in with the iron, straight and slowly,
   letting the heat do the work. Stop when it sits flush with the surface; don't push it past.
4. Lift the iron straight off and, while the plastic is still soft, press the insert flush with a flat
   piece of metal. Let it cool for a minute.
5. Check: an M3 screw turns in by hand, straight.

## Assemble the lid and the plate

For the LCD:

1. Lay the plate face down. Push four M2.5 × 20 mm countersunk screws through its front, into the
   posts on its back; the heads sit flush in their countersinks.
2. Lower the display onto the posts, bezel first, its holes over the screws, and fasten it with the
   four M2.5 nuts behind its board. The bezel lies against the plate and the window shows the screen.
3. Plug the Dupont cable onto the backpack's 4-pin I2C header.
4. Set the plate into the rebate in the lid's face from inside, window toward the opening, and drive
   the four M3 × 6 mm screws through its corners into the face's inserts.
5. Plug the cable's other end onto J8, GND to GND through to SCL to SCL: a straight cable, each wire
   to the pin of the same name. Check the labels on the backpack against J8's silkscreen before power.
6. Lower the lid onto the base, its jack half-holes over the jack noses, and drive the four
   M3 × 8 mm screws from underneath, up through the counterbores in the base's front columns and back
   lugs into the lid's inserts.
7. Check: the lid sits on the base all round with no gap, each jack nose sits centred in its full
   round hole, and the display's whole screen shows through the window.

For the OLED or the e-ink, steps 1–3 are instead:

1. Drive an M2.5 × 6 mm pan head screw through each clip's hole into a post on the plate's back, a
   few turns, so the clip still turns. Turn each clip to point away from the board's place.
2. Lay the plate face down and set the display in, glass first, between the four posts: either OLED
   with its pin header on the left, seen from the front (the Waveshare one upside down, the
   2.42OLED-IIC the right way up), the e-ink with its 40-pin socket at
   the top. The glass lies against the plate and the window shows the screen.
3. Turn each clip over the board's corner and tighten its screw until the clip holds the board
   without bending it. Plug the cable onto the display: for the OLED, a 4-wire cable onto VCC, GND,
   SDA and SCL by label; for the e-ink, Waveshare's PH2.0 cable into its socket.

Then set the plate into the lid (step 4), and plug the cable's other end onto the header by label,
checked against the silkscreen before power: the OLED's onto J8, its SDA and SCL crossed over (the
module's order is GND VCC SCL SDA, J8's GND VCC SDA SCL); the e-ink's eight Dupont ends onto J9.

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

| Path                                  | What it is                                                                                                                                                                                                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `case/board.py`                       | Reads the HAT's board file with the HAT's own s-expression reader (`apps/hat/hat/sexpr.py`; no KiCad needed): the outline, H1–H4, J1–J6, SW1, J8, J9 and D6, in the HAT board frame                                                                                                  |
| `case/parts.py`                       | Every number the board file doesn't hold, each with its source (a datasheet, a standard, or #534 where it names none): the jack nose, the button plunger, the Pi 4's ports, the stack heights, the screws, inserts and feet. Numbers no official source gives are named `*_ESTIMATE` |
| `case/design.py`                      | The case's own defaults: 2.4 mm walls, 0.3 mm clearance, 0.6 mm lettering, 45° overhangs, the front room, the lid screws' columns, the feet's recesses, the print bed                                                                                                                |
| `case/base.py`                        | The base, built in its assembled position from the back wall's and the left wall's features, and the two test pieces as sections of it                                                                                                                                               |
| `case/backwall.py`                    | The back wall: where it sits, its jack half-holes, USB-C opening and pockets, and the bosses                                                                                                                                                                                         |
| `case/buttonwall.py`                  | The left wall's button hole and microSD pocket, and the button cap, in their assembled positions                                                                                                                                                                                     |
| `case/lid.py`                         | The lid, each display's front plate, and the display module as solids, in their assembled positions; the face's own frame (u along x, v up the slope, n out of the face)                                                                                                             |
| `case/displays.py`                    | The display profiles: each display module as one data entry, with its source, how it mounts (screws or clips) and whether it's confirmed                                                                                                                                             |
| `case/finish.py`                      | The finishing details: the vent slots in the base's side walls and the lid's back wall, the Port labels and the wordmark, each laid out to read the right way round on the real part                                                                                                 |
| `case/stack.py`                       | The **Device**'s stack as boxes, for collision tests: the Pi 4 and its ports, the standoffs, the HAT and its jacks, headers and SW1, a 7 mm heatsink and a Dupont plug on J8. Grown by the clearance, it overlaps no case part                                                       |
| `case/build.py`                       | Lays each part on the bed and writes its STL and 3MF                                                                                                                                                                                                                                 |
| `case/stl.py`                         | Reads an STL and finds its open edges, for the watertight test                                                                                                                                                                                                                       |
| `tests/`                              | `unittest`, against the board file as committed, like the HAT's board tests                                                                                                                                                                                                          |
| `venv.sh`                             | Makes `.venv/` with uv; `check.sh` and `build.sh` run it first                                                                                                                                                                                                                       |
| `requirements.in`, `requirements.txt` | The pinned CadQuery and ruff, and every package they pull in, locked for macOS and Linux                                                                                                                                                                                             |
| `ruff.toml`                           | The lint rules `check.sh` runs                                                                                                                                                                                                                                                       |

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
`tests/test_back_wall.py` checks the print's handedness, and `tests/test_finish.py` that the lettering
reads the right way round from outside. Read the model itself, in the board frame,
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
- the LCD's bezel height (10.4 mm: the module's 14.0 mm less its 1.6 mm board and an estimated 2.0 mm
  of rear parts), and where its viewing and active areas sit (centred on the board), which place the
  plate's window and posts;
- every number in the OLED and e-ink profiles but the 2.42OLED-IIC's measured board, holes, glass and
  active area, until a test print of each plate has been checked
  against its panel (see [Display profiles](#display-profiles)): above all the e-ink's mounting holes
  (assumed, not published), where its panel, PH2.0 socket and 40-pin socket sit, its panel's
  thickness (1.2 mm with its tape), the OLEDs' headers, rear parts and glass thickness, where the
  2.42OLED-IIC's glass and active area sit on its board (taken as centred), and the 7 × 7 mm corners each
  board is taken to keep free round its holes for the clips;
- the PCF8574 backpack's size and place (41.5 × 19.3 mm along the LCD's top edge) and where its
  I2C plug sits, which the lid's room and the cable path are checked against;
- the lettering's font: DejaVu Sans Bold where it's installed (CI's Ubuntu has it); OCCT takes a
  close font where it isn't, so a build on another machine may letter slightly differently;
- SW1's travel: the PTS645 series' 0.25 +0.2/−0.1 mm, taken at its 0.45 mm worst case. The
  VL31-2's own drawing wasn't checked; the button-wall test piece is where a press shows it.
