# MeatGeek HAT

A printed board that plugs onto a Raspberry Pi 4's 40-pin header and replaces the hand-wired
**Device**: the MCP3008 ADC, the probe circuits and the **Port** jacks. The full spec is issue #383.

The schematic is complete (#385, #386): the Pi 4 header, the MCP3008 and its analog 3.3V rail, the five
**Ports**, the spare ADC header, the I2C and e-ink display headers, the button, the status LED and the
unpopulated HAT ID EEPROM, from schematic code to a checked netlist and a JLCPCB BOM. The board (#387)
fixes the outline, holes, Pi header, jacks, button, LED, vent and design rules; `place.py` places every
other part and Freerouting routes it (#388, [Route it](#route-it)). `fab.sh` turns the routed board into
JLCPCB's order files. To solder the through-hole parts onto an assembled board and bring it up on a
Pi, step by step, follow [the soldering guide](SOLDERING.md).

![The board from above](images/board-top.png)

Like `apps/ios`, this is not an Nx project. The `HAT` workflow (`.github/workflows/hat.yml`) runs
`check.sh` in the `kicad/kicad:10.0.8` image on every pull request that touches `apps/hat`. The tag is
pinned because `roundtrip.py` compares files byte for byte, and another 10.0.x may write them differently.

## Layout

| Path                       | What it is                                                                                                                                                                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hat/circuit.py`           | The schematic, as code: symbols, parts with LCSC numbers, and the net of every pin                                                                                                                                                                                        |
| `hat/kicad.py`             | Writes the circuit as a symbol library and schematic in KiCad 9's file format, which KiCad 10 opens as is                                                                                                                                                                 |
| `hat/sexpr.py`             | Small S-expression reader the test uses on the netlist                                                                                                                                                                                                                    |
| `generate.py`              | Writes `kicad/` from `hat/circuit.py`                                                                                                                                                                                                                                     |
| `layout.py`                | Wrote the starting board, `kicad/meatgeek-hat.kicad_pcb`, and the board rules in `kicad/meatgeek-hat.kicad_pro`. Run once; it refuses to overwrite the board without `--force`                                                                                            |
| `hat/cpl.py`               | Converts KiCad's placement CSV into JLCPCB's CPL columns and narrows the BOM to the parts it places                                                                                                                                                                       |
| `place.py`                 | Places every part `layout.py` left beside the board, and rings each M2.5 hole with a no-copper rule area                                                                                                                                                                  |
| `route.py`, `route.sh`     | Place and route: `place.py`, Freerouting, then GND pours and the design rule check ([Route it](#route-it))                                                                                                                                                                |
| `render.sh`                | Draws `images/`: top and bottom 3D renders and a plot of both copper layers                                                                                                                                                                                               |
| `fab.sh`                   | The fab command (below)                                                                                                                                                                                                                                                   |
| `kicad/`                   | The KiCad project. The board and project file are saved by KiCad 10 (board format `20260206`), which KiCad 9 cannot open; the schematic and symbol library are generated in KiCad 9's format. Do not edit the schematic by hand                                           |
| `roundtrip.py`             | Checks that KiCad 10 saves the board and the project file byte for byte as committed, so opening the project leaves git clean ([Opening the project](#opening-the-project-in-kicad))                                                                                      |
| `tests/test_netlist.py`    | Parses the netlist KiCad exports and asserts every connection in the spec                                                                                                                                                                                                 |
| `tests/test_board.py`      | Asserts the board's outline, holes, header, jacks and labels, vent and keep-out, rules and net classes, that every schematic part is on it with its nets, and #388's placement rules (top side, Port blocks, 3 mm around the holes, headers by an edge) and the GND pours |
| `tests/test_cpl.py`        | Asserts the CPL columns and the narrowed BOM                                                                                                                                                                                                                              |
| `SOLDERING.md`             | The bench guide: checks before soldering, then one step per hand-soldered part with the bring-up checks on the Pi                                                                                                                                                         |
| `tests/test_soldering.py`  | Asserts `SOLDERING.md` has one step per through-hole part on the board, names no part the board lacks, and names J1's and J9's GND pins as the board has them                                                                                                             |
| `bom/meatgeek-hat-bom.csv` | The JLCPCB BOM, exported from the schematic by `kicad-cli`                                                                                                                                                                                                                |
| `check.sh`                 | The one command (below)                                                                                                                                                                                                                                                   |

The schematic joins each pin to its net with a label on the pin's end, so it reads as a list of
labelled parts rather than a wired drawing. Connectivity is exactly what `hat/circuit.py` says.

## The command

```sh
apps/hat/check.sh
```

It regenerates the schematic and netlist, runs the tests in `tests/` (netlist, board and CPL), checks
that KiCad saves the board and project unchanged (`roundtrip.py`), runs `kicad-cli`'s electrical rules
check (failing on any error) and writes the BOM. Build outputs (`build/meatgeek-hat.net`,
`build/erc.rpt`) are not committed; the schematic, symbol library and BOM are, so commit them after a
change to `hat/circuit.py`. To run only the tests against an existing netlist:
`python3 -m unittest discover -s apps/hat/tests` (from the repo root, after `check.sh` has run once).

## The board

`layout.py` wrote the starting board, `kicad/meatgeek-hat.kicad_pcb`, from the exported netlist with
KiCad's Python (`pcbnew`); `route.sh` places and routes it ([Route it](#route-it)):

- Outline 65 × 56.5 mm with 3 mm corners (the Raspberry Pi HAT mechanical drawing); board origin for
  fab files at its bottom-left corner.
- H1–H4: M2.5 holes on the Pi 4's 58 × 49 mm pattern, board-only parts: at x 3.5 and 61.5 mm (3.5 mm in
  from each short edge) and y 3.5 and 52.5 mm (3.5 mm from the header edge, 4.0 mm from the jack edge).
- J1, the 2×20 socket, on the underside, pin 1 at (8.37, 4.77) from the top-left corner: it mates with the
  Pi's header, as the standoffs set the gap.
- J2–J6, CUI SJ1-3533NG jacks (8.2 mm body, per the datasheet), on the far long edge, SMOKER, FOOD 1–4 from left to right
  at a 10 mm pitch (centres 12.5–52.5 mm), with the label on the silkscreen above each. The body's
  front face sits on the edge and the barrel stands out past it. The courtyards clear those of the corner
  holes by 2.25 mm at SMOKER (H3) and 0.65 mm at FOOD 4 (H4): the jack's body sits off-centre from its barrel.
- SW1 (a C&K PTS645 right-angle tactile switch) and D6 on the left-hand short edge, the Pi 4's microSD
  end, not the jack edge: the jacks' courtyards span 8.7–57.9 mm of it and the corner holes take the
  rest. Not the right-hand edge either: it faces the Pi's USB and Ethernet ports, which stand at the
  HAT's height.
  SW1's plunger faces the edge, its tip 0.85 mm back from it, so it is recessed.
- A rule area over the Pi 4's SoC (no parts, tracks, vias or copper) with four 1.5 × 13 mm vent slots,
  both centred on the SoC's 15 mm lid, which spans 21.75–36.75 mm across and 16–31 mm down (the
  [Pi 4 mechanical drawing](https://datasheets.raspberrypi.com/rpi4/raspberry-pi-4-mechanical-drawing.pdf)
  and its DXF). The area is the lid and 1.5 mm round it; the slots span 22.5–36 mm by 17–30 mm.
- JLCPCB 2-layer 1.6 mm rules in the project: 0.127 mm track and clearance, 0.5 mm via with 0.13 mm ring,
  0.3 mm holes, 0.3 mm copper to edge. Net classes: **Power** (`GND`, `+3V3`, `+5V`, `DISP_VCC`; 0.5 mm
  tracks) and **Analog** (`+3V3A`, each Port's `*_NODE` and `*_ADC`, `ADC_CH5`–`ADC_CH7`; 0.3 mm tracks,
  0.3 mm clearance), and **Clock** (`SPI0_SCLK`; 0.3 mm clearance from every other net, as the analog
  nets keep). #457 asked for 0.5 mm on the clock; the owner accepted 0.3 mm, because neither Freerouting
  nor `route.py`'s fix-up tracks keep 0.5 mm, and the routed board had 43 clearance errors at it.
  Everything else is **Default** (0.25 mm).
- `place.py` places every other part (#388), all surface-mount parts on the top side:
  - Each **Port**'s TVS diode, divider, series resistor and filter cap in a 2 × 2 block just behind its
    jack, above the jack's label and below U1. The block's own references are not printed, so the label
    (SMOKER, FOOD 1–4) overlaps no text or pad. FOOD 1 and FOOD 2's jacks sit right behind the vent, so
    their blocks sit beside it: FOOD 1's left of it next to SMOKER's, FOOD 2's right of it.
  - U1 right of the vent, turned so CH0–CH7 face the Port blocks and the SPI pins face J1; C3 and C4 on
    its VDD and VREF pins, FB1, C1 and C2 (the `+3V3A` filter) between it and the vent. Rule areas keep
    every track out from under U1's body (MCP3008 datasheet §6.4): none between its pad rows on `F.Cu`,
    none in its courtyard on `B.Cu`.
  - The display parts by J1's I2C pins in the top-left corner: Q1, Q2, R11, R12. JP1 (the display's
    supply) on the left edge just below J1's 5V pins (2, 4), its pin 1 (`+5V`) nearest them. J8 (I2C) on
    the left edge below the LED. J9 (e-ink) and J7 (spare ADC) on the right-hand edge, J9's pin 1 at
    y 14.5 so its body keeps more than 1 mm from the Pi's PoE header J14 (x 59–64, y 7.14–12.14), and
    J7's pin 1 at y 36 so its courtyard keeps 4.35 mm from H4's centre.
  - Silkscreen legends name every header pin: J8 **GND VCC SDA SCL**, J9 **VCC GND DIN CLK CS DC RST
    BUSY**, J7 **CH5 CH6 CH7 3V3 GND**, and JP1's ends **5V** (pin 1) and **3V3** (pin 3). Every legend
    and reference sits on the board, and KiCad's silkscreen checks report none of them.
  - R13 beside D6, R17 (the button's 1 kΩ series resistor) beside SW1; the DNP EEPROM parts (U2, R14–R16, C10) by J1's ID pins (27, 28).
  - A rule area around each M2.5 hole: no tracks, vias or pour within 3 mm of the hole's edge. J1's end
    pins (1, 2 by H1; 39, 40 by H2) sit inside that ring, where the Pi puts them, so the ring stops short of
    them.
- Freerouting routes every net. `route.py` then adds GND stitching vias (a row along each edge and a
  grid across the board every 6 mm, no two closer than 5 mm, wherever one clears other copper, the
  assembled parts and the rule areas), pours GND over the whole board on both `F.Cu` and `B.Cu`, and joins
  any copper still left apart (a connection Freerouting left, or GND cut off between J1's pins) with
  tracks it finds on a 0.1 mm grid, then tries what is left again with 0.127 mm tracks on a 0.05 mm grid.
  A piece still walled in (`SMOKER_ADC` at U1 pin 1, between C2 and the other ADC tracks) gets a last
  try: `route.py` lifts every other net's unlocked track within 2.5 mm of it, joins it, then joins
  those nets again the same way. The design rule check reports 0 errors and 0 unconnected items.
- The GND pours join through-hole pads by thermal reliefs, so a normal iron solders them, and
  surface-mount pads solid. J1's and J9's GND pins are the exception and join the pour solid: between
  their rows of pins and tracks the pour breaks into slivers, and a relief's spokes reach only those,
  which the DRC rejects as starved. The owner accepted this (#457); J1 and J9 need a hotter iron on
  their GND pins.

### Route it

The board is placed and routed by script, not by hand; KiCad's editor is needed only when parts are
added or removed. To redo it, for example after a change to `hat/circuit.py`:

1. `apps/hat/check.sh`: regenerates the schematic and exports the netlist.
2. Only if parts were added or removed: bring the board up to date with the schematic in KiCad
   (PCB Editor, Tools > Update PCB from Schematic), save, and give each new part a line in `place.py`'s
   `PLACEMENT`. `place.py` stops and names any part left without one.
3. `apps/hat/route.sh`. It runs `place.py`, which removes every track and GND zone and places the parts;
   exports the board to Specctra DSN; routes it with Freerouting 2.1.0 (headless, pinned with its
   SHA-256, downloaded to `build/` on first use; it runs its full 999 passes, about 10 minutes); imports
   the session with `pcbnew`; adds the stitching vias; pours and fills GND on both copper layers; joins
   what is left apart; and runs the design rule check, failing on any error or unrouted connection.
   Needs Java 21 or later and KiCad's Python, of the KiCad version that last saved the board (10 today).
4. `apps/hat/render.sh` redraws `images/`. Look at them, then run `apps/hat/check.sh` and
   `apps/hat/fab.sh`, and commit the board and the images.

Freerouting routes on several threads, so two runs may route the same board differently. If the check
still finds an unrouted connection (`route.py` prints `left unjoined`), run it again, or move the parts
near it in `place.py`.

![Top](images/board-top.png) ![Bottom](images/board-bottom.png)

![Copper: front red, back blue](images/board-copper.png)

## Fab files

```sh
apps/hat/fab.sh
```

It runs the design rule check (with schematic parity) and stops on any error, an unrouted connection
included, then runs schematic parity again at every severity and stops on any item at all: the
schematic's global labels name each net as the board does, `place.py` gives every pad its net and
every footprint the symbol's BOM flag, so the board matches the schematic exactly (#457). Then it writes `build/fab/`: `meatgeek-hat-gerbers.zip` (Gerbers for both copper, mask, paste
and silkscreen layers and the outline, the Excellon drill file and its map), `meatgeek-hat-cpl.csv`
(`Designator,Mid X,Mid Y,Layer,Rotation`, millimetres from the board's bottom-left corner) and
`meatgeek-hat-bom.csv`. JLCPCB assembles surface-mount parts on the top side only (#383), so both list
only those: the BOM is `bom/meatgeek-hat-bom.csv` (which `check.sh` exports) narrowed to the parts in
the CPL. The through-hole parts, J1 on the underside, J2–J9, JP1 and SW1, are soldered by hand. On
JLCPCB: upload the zip, choose 2 layers and 1.6 mm, turn on assembly, and give it the BOM and the CPL.
`hat/cpl.py` corrects the rotation where JLCPCB's footprint's zero angle differs from KiCad's (U1's
SOIC-16 by −90°, Q1 and Q2's SOT-23 by 180°); `tests/test_cpl.py` checks every assembled part's pads
against JLCPCB's footprint. Still look at each part in JLCPCB's preview before paying.
`ALLOW_UNROUTED=1 apps/hat/fab.sh` writes the files even with unrouted connections, for a look before
routing; any other rule error still stops it.

## Installing the tools

Python 3.10 or later (standard library only) and KiCad 10, which provides `kicad-cli` and the
`pcbnew` module. KiCad 9 cannot open the board, and a later KiCad would rewrite it.
`fab.sh` also needs `zip` (preinstalled on macOS and most Linux systems).

- macOS: `brew install --cask kicad` (puts `kicad-cli` on the PATH). Checked with KiCad 10.0.8, the
  version Homebrew ships and the one in CI's `kicad/kicad:10.0.8` image.
- Ubuntu: `sudo add-apt-repository ppa:kicad/kicad-10.0-releases && sudo apt install kicad`.
- Docker, in the image CI uses, from the repo root:
  `docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD:/w" -w /w kicad/kicad:10.0.8 bash apps/hat/check.sh`.
- `layout.py`, `place.py`, `route.py` and `roundtrip.py` (which `check.sh` runs) need KiCad's Python and
  its `pcbnew` module: on macOS
  `/Applications/KiCad/KiCad.app/Contents/Frameworks/Python.framework/Versions/Current/bin/python3`, on
  Ubuntu the system `python3`. `check.sh` and `route.sh` look in both places; `KICAD_PYTHON` overrides
  them. `route.sh` also needs Java 21 or later (`brew install --cask temurin`) for Freerouting.
- Elsewhere, point `KICAD_CLI` at the binary: `KICAD_CLI=/path/to/kicad-cli apps/hat/check.sh`.

The ERC needs no KiCad libraries: every symbol is defined in `hat/circuit.py`. Footprints name the
standard KiCad footprint libraries; `layout.py` reads them from the KiCad install
(`KICAD10_FOOTPRINT_DIR` overrides the path), and the board file carries a copy of each footprint.

### Opening the project in KiCad

Open `apps/hat/kicad/meatgeek-hat.kicad_pro` in KiCad 10. The board and `meatgeek-hat.kicad_pro` are
committed exactly as KiCad 10 writes them, every default included, so opening the PCB editor, saving and
quitting leaves `git status` clean. What KiCad writes beside them, `*.kicad_prl` (window and view state),
`kicad/.history/` (its local history), `~*.lck` (open-file locks), `fp-info-cache` and `*-backups/`, is
in `apps/hat/.gitignore`. `roundtrip.py` proves it on every run of `check.sh`: in a copy of `kicad/` it
loads and saves the board with `pcbnew`, has KiCad write the project file in full, and fails if either
differs from the committed file by a byte, naming the file to commit as KiCad writes it.

A KiCad that quit without closing the project (a crash, a killed process) leaves its `~*.lck` behind,
and the next open warns that the file is open elsewhere; delete the lock if no KiCad is running.

## Circuit

Pin map, as built (Pi 4 header, J1). The netlist test asserts every row.

| Function      | BCM GPIO | Physical pin                 | Goes to                                                                   |
| ------------- | -------- | ---------------------------- | ------------------------------------------------------------------------- |
| SPI0 MOSI     | 10       | 19                           | MCP3008 DIN (U1 pin 11); e-ink DIN (J9 pin 3)                             |
| SPI0 MISO     | 9        | 21                           | MCP3008 DOUT (U1 pin 12)                                                  |
| SPI0 SCLK     | 11       | 23                           | MCP3008 CLK (U1 pin 13); e-ink CLK (J9 pin 4)                             |
| SPI0 CE0      | 8        | 24                           | MCP3008 CS/SHDN (U1 pin 10)                                               |
| SPI0 CE1      | 7        | 26                           | e-ink CS (J9 pin 5)                                                       |
| e-ink DC      | 25       | 22                           | J9 pin 6                                                                  |
| e-ink RST     | 17       | 11                           | J9 pin 7                                                                  |
| e-ink BUSY    | 24       | 18                           | J9 pin 8                                                                  |
| I2C1 SDA      | 2        | 3                            | Q1 source; Q1 drain to display SDA (J8 pin 3)                             |
| I2C1 SCL      | 3        | 5                            | Q2 source; Q2 drain to display SCL (J8 pin 4)                             |
| Button        | 5        | 29                           | R17 (1 kΩ) to SW1 to GND; the Pi's internal pull-up, active low           |
| Status LED    | 6        | 31                           | R13 470Ω, D6 anode; D6 cathode to GND; active high                        |
| ID_SD / ID_SC | 0 / 1    | 27 / 28                      | U2 SDA / SCL (not populated)                                              |
| 3.3V          |          | 1, 17                        | FB1 to the analog rail; BSS138 gates; jumper JP1 pin 3; e-ink VCC; EEPROM |
| 5V            |          | 2, 4                         | jumper JP1 pin 1 only                                                     |
| GND           |          | 6, 9, 14, 20, 25, 30, 34, 39 | ground                                                                    |

Every other header pin (7, 8, 10, 12, 13, 15, 16, 32, 33, 35–38, 40) is no-connect.

- Analog 3.3V (`+3V3A`): the Pi's 3.3V through FB1 (600Ω at 100MHz), with C1 10µF and C2 100nF to
  ground. It feeds the divider tops, the MCP3008's VDD and VREF (each decoupled with 100nF, C3 and C4)
  and the spare header.
- **Ports**: five copies of one circuit, built by `port()` in `hat/circuit.py`. `+3V3A` → 1kΩ 0.1% →
  tip node (jack tip) → 1kΩ → ADC channel, with 100nF from the channel to ground, and a 3.3V ESD/TVS
  diode from the tip to ground. Ring and sleeve are on ground, so a mono plug works. The Pt1000 sits
  from tip to ground (ADR 0002).

  | Port                     | Jack | Divider | Series | Filter cap | TVS | ADC |
  | ------------------------ | ---- | ------- | ------ | ---------- | --- | --- |
  | **Smoker Port** (SMOKER) | J2   | R1      | R2     | C5         | D1  | CH0 |
  | **Food Port** 1 (FOOD 1) | J3   | R3      | R4     | C6         | D2  | CH1 |
  | **Food Port** 2 (FOOD 2) | J4   | R5      | R6     | C7         | D3  | CH2 |
  | **Food Port** 3 (FOOD 3) | J5   | R7      | R8     | C8         | D4  | CH3 |
  | **Food Port** 4 (FOOD 4) | J6   | R9      | R10    | C9         | D5  | CH4 |

- Spare ADC header J7 (1x5): 1 CH5, 2 CH6, 3 CH7, 4 `+3V3A`, 5 GND. Nothing else touches CH5–CH7.
- I2C display header J8 (1x4): 1 GND, 2 VCC, 3 SDA, 4 SCL, the common backpack order. VCC comes only
  from jumper JP1 (1x3): a shunt on pins 1–2 gives 5V, on 2–3 the Pi's 3.3V. Without a shunt the display
  gets no power. Q1 and Q2 (BSS138) shift SDA and SCL: gate on the Pi's 3.3V, source on the Pi side
  (no pull-up on the board: the Pi 4 has 1.8kΩ to 3.3V), drain on the display side, with R11 and R12
  10kΩ to the selected VCC. A 5V backpack never puts 5V on the Pi's pins.
- E-ink header J9 (1x8), Waveshare's order: 1 VCC (the Pi's 3.3V), 2 GND, 3 DIN, 4 CLK, 5 CS (CE1),
  6 DC, 7 RST, 8 BUSY.
- Button SW1: a side-push (right-angle) through-hole tactile switch from GPIO5 to ground, through R17
  (1 kΩ, C21190), so a press cannot short the pin if software ever drives it high. The layout sets it
  back from the board edge so it is recessed.
- Status LED D6 (red, 0603): GPIO6 → R13 470Ω → anode; cathode to ground. About 3mA at 3.3V.
- HAT ID EEPROM U2 (24C32, SOIC-8), address 0x50 (A0–A2 to ground), VCC on the Pi's 3.3V with C10
  100nF. R14 and R15 (3.9kΩ) pull ID_SD and ID_SC up; R16 (10kΩ) pulls WP up, so the EEPROM is
  write-protected until WP (U2 pin 7) is tied to ground to program it. U2, R14, R15, R16 and C10 are
  marked not populated (DNP): they are in the schematic and the netlist, and left out of the BOM.

## Parts

Every part JLCPCB supplies has an LCSC number and its JLCPCB class in the schematic's `LCSC` and
`JLC Class` fields, the not-populated EEPROM parts included, so a later revision can just populate them. The numbers were
checked against JLCPCB's parts search on 2026-11-30. Basic parts: C1 (C15850), C2–C10 (C14663), FB1
(C1002), R2, R4, R6, R8, R10, R17 (C21190), R11, R12, R16 (C25804), R13 (C23179), R14, R15 (C23018) and
D6 (C2286). Extended parts, and why:

| Ref                | Part                                                   | LCSC                                       | Why Extended                                                                                                                                                                    |
| ------------------ | ------------------------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U1                 | Microchip MCP3008-I/SL, SOIC-16                        | C1520159                                   | The ADC the spec and the controller use; JLCPCB lists it as Extended                                                                                                            |
| R1, R3, R5, R7, R9 | Fenghua TD03G1001BT, 1kΩ 0.1% 25ppm thin film, 0603    | C666921                                    | Basic resistors are 1%; the divider needs 0.1% so the **Ports** read alike                                                                                                      |
| D1–D5              | onsemi ESD5Z3.3T1G, SOD-523                            | C61148                                     | JLCPCB's Basic library has no 3.3V ESD or TVS diode (searched for TVS, ESD, PESD and SMF on 2026-11-30). This is a common 3.3V unidirectional one with large stock              |
| Q1, Q2             | BSS138, SOT-23                                         | C78284                                     | The spec names the BSS138, and no BSS138 is Basic. The Basic 2N7002 has a gate threshold up to 2.5V, too close to the 3.3V gate drive                                           |
| J1                 | BOOMELE 2.54-2\*20P female socket, through-hole        | C5124634                                   | Headers are never Basic. Its 8.5mm height suits a stacking spacer; the layout task confirms the 11mm standoff fit                                                               |
| J7, J8, J9, JP1    | HX PZ2.54 1x5, 1x4, 1x8, 1x3 pin headers, through-hole | C32713271, C32713270, C32713274, C32713269 | Headers are never Basic. One family with large stock. JLCPCB does not place them (the CPL is surface-mount only), so they are under [Hand-soldered parts](#hand-soldered-parts) |
| U2 (DNP)           | Microchip AT24C32D-SSHM-T, SOIC-8                      | C60583                                     | Not populated. The 24C32 the spec names; no EEPROM is Basic                                                                                                                     |

### Hand-soldered parts

JLCPCB places only surface-mount parts on the top side, so the builder buys and solders everything
below (#387, #457). J2–J6 and SW1 carry `MPN`, `Manufacturer` and `Source` fields instead of an LCSC
number; J1, J7–J9 and JP1 have LCSC numbers in `bom/meatgeek-hat-bom.csv`, but the order's BOM drops
them, since the CPL does not place them. Order all of them separately, then solder them with
[the soldering guide](SOLDERING.md):

| Ref              | Part                                                                                                                                  | Source                                                                | Why this part                                                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| J2–J6            | CUI Devices SJ1-3533NG, 3.5mm stereo right-angle through-hole jack                                                                    | DigiKey or Mouser                                                     | An 8.2 mm body, so five fit the 65 mm edge clear of the Pi's corner holes                                                                                        |
| SW1              | C&K PTS645VL31-2 LFS, 6 mm right-angle through-hole tactile switch                                                                    | DigiKey or Mouser, or LCSC C2799147                                   | Its pegs are plated pads, so no copper sits near a bare hole. The Alps SKRTLAE010 before it put pads 0.10–0.15 mm from its locating holes, under JLCPCB's 0.2 mm |
| J1               | Sullins PPTC202LFBN-RC, 2×20 2.54 mm female socket, through-hole, on the underside                                                    | DigiKey or Mouser, or LCSC C5124634 (the BOOMELE socket above)        | Mates with the Pi 4's header; the standoffs set the gap                                                                                                          |
| J7, J8, J9, JP1  | Cut from one Sullins PRPC040SAAN-RC 1×40 2.54 mm breakaway header strip: 5, 4, 8 and 3 pins                                           | DigiKey or Mouser, or LCSC C32713271, C32713270, C32713274, C32713269 | One 40-pin strip makes all four (20 pins)                                                                                                                        |
| JP1's jumper cap | Sullins QPC02SXGN-RC, 2.54 mm shunt                                                                                                   | DigiKey or Mouser, or LCSC C100114                                    | Sets the display supply: across pins 1–2 for 5V, 2–3 for 3V3                                                                                                     |
| Standoffs        | Four M2.5 × 11 mm standoffs and the M2.5 screws to hold them: female-female takes eight screws, male-female four screws and four nuts | Any                                                                   | The Raspberry Pi HAT spec's 11 mm stack between the Pi and the HAT                                                                                               |

The spec asks for a low-capacitance diode, and D1–D5's 105pF is not low. It matters little here: each
diode sits on a tip node, and the 100nF filter behind that node is far larger.

SW1's footprint has two plated mounting pegs with no pad number that the symbol does not carry; they
are mechanical and stay unconnected.
