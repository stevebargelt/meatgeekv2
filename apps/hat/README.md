# MeatGeek HAT

A printed board that plugs onto a Raspberry Pi 4's 40-pin header and replaces the hand-wired
**Device**: the MCP3008 ADC, the probe circuits and the **Port** jacks. The full spec is issue #383.

The schematic is complete (#385, #386): the Pi 4 header, the MCP3008 and its analog 3.3V rail, the five
**Ports**, the spare ADC header, the I2C and e-ink display headers, the button, the status LED and the
unpopulated HAT ID EEPROM, from schematic code to a checked netlist and a JLCPCB BOM. The board (#387) is
a starting point: the outline, holes, Pi header, jacks, button, LED, vent and design rules are done, every
other part waits beside the board, and placing and routing them is a hand task in the KiCad GUI
([Route it](#route-it)). `fab.sh` turns the finished board into JLCPCB's order files.

Like `apps/ios`, this is not an Nx project, and CI does not run it yet.

## Layout

| Path | What it is |
|---|---|
| `hat/circuit.py` | The schematic, as code: symbols, parts with LCSC numbers, and the net of every pin |
| `hat/kicad.py` | Writes the circuit as a KiCad 9 symbol library and schematic |
| `hat/sexpr.py` | Small S-expression reader the test uses on the netlist |
| `generate.py` | Writes `kicad/` from `hat/circuit.py` |
| `layout.py` | Wrote the starting board, `kicad/meatgeek-hat.kicad_pcb`, and the board rules in `kicad/meatgeek-hat.kicad_pro`. Run once; it refuses to overwrite the board without `--force` |
| `hat/cpl.py` | Converts KiCad's placement CSV into JLCPCB's CPL columns and narrows the BOM to the parts it places |
| `fab.sh` | The fab command (below) |
| `kicad/` | The generated KiCad project. Opens in KiCad 9 or later. Do not edit the schematic by hand |
| `tests/test_netlist.py` | Parses the netlist KiCad exports and asserts every connection in the spec |
| `tests/test_board.py` | Asserts the board's outline, holes, header, jacks and labels, vent and keep-out, rules and net classes, and that every schematic part is on it with its nets. Still holds after placing and routing |
| `tests/test_cpl.py` | Asserts the CPL columns and the narrowed BOM |
| `bom/meatgeek-hat-bom.csv` | The JLCPCB BOM, exported from the schematic by `kicad-cli` |
| `check.sh` | The one command (below) |

The schematic joins each pin to its net with a label on the pin's end, so it reads as a list of
labelled parts rather than a wired drawing. Connectivity is exactly what `hat/circuit.py` says.

## The command

```sh
apps/hat/check.sh
```

It regenerates the schematic and netlist, runs the tests in `tests/` (netlist, board and CPL), runs `kicad-cli`'s electrical rules
check (failing on any error) and writes the BOM. Build outputs (`build/meatgeek-hat.net`,
`build/erc.rpt`) are not committed; the schematic, symbol library and BOM are, so commit them after a
change to `hat/circuit.py`. To run only the tests against an existing netlist:
`python3 -m unittest discover -s apps/hat/tests` (from the repo root, after `check.sh` has run once).

## The board

`kicad/meatgeek-hat.kicad_pcb` is edited by hand from here on; nothing regenerates it. `layout.py` wrote it
from the exported netlist with KiCad's Python (`pcbnew`):

- Outline 65 × 56.5 mm; board origin for fab files at its bottom-left corner.
- H1–H4: M2.5 holes at 3.5 mm from each corner (the Pi 4's 58 × 49 mm pattern), board-only parts.
- J1, the 2×20 socket, on the underside, pin 1 at (8.37, 4.77) from the top-left corner: it mates with the
  Pi's header, as the standoffs set the gap.
- J2–J6 on the far long edge, SMOKER, FOOD 1–4 from left to right at a 13 mm pitch, the nose of each jack
  in the notch its footprint cuts in the edge, with the label on the silkscreen above it.
- SW1 and D6 on the right-hand short edge, not the jack edge: five jacks fill all 65 mm of it. SW1's
  plunger faces the edge, its tip 1.3 mm back from it (the courtyard 1 mm), so it is recessed.
- A rule area over the Pi 4's SoC (17–35 mm across, 23–41 mm down: no parts, tracks, vias or copper) with
  four 1.5 × 12 mm vent slots. The SoC position is an estimate from the Pi 4 board, so the area is
  larger than the SoC's 15 mm lid.
- JLCPCB 2-layer 1.6 mm rules in the project: 0.127 mm track and clearance, 0.5 mm via with 0.13 mm ring,
  0.3 mm holes, 0.3 mm copper to edge. Net classes: **Power** (`GND`, `+3V3`, `+5V`, `DISP_VCC`; 0.5 mm
  tracks) and **Analog** (`+3V3A`, each Port's `*_NODE` and `*_ADC`, `ADC_CH5`–`ADC_CH7`; 0.3 mm tracks,
  0.3 mm clearance). Everything else is **Default** (0.25 mm).
- Every other part from the schematic is beside the board, right of it, sorted by reference, with its
  connections shown as unrouted lines (the ratsnest). The DNP EEPROM parts are there too; they get no
  placement line in the CPL and no BOM line.

### Open problem: the end jacks sit on the corner holes

KiCad's design rule check reports, besides the unrouted connections:

- J2 (SMOKER) and J6 (FOOD 4) overlap the bottom holes H3 and H4: courtyards, and the jacks' locating
  pegs on the M2.5 holes. The SJ1-3523N footprint is 12.6 mm wide (its edge cut-out spans 13 mm), so
  five of them need the whole 65 mm edge, and the Pi's holes sit 3.5 mm in from its corners. No spacing
  fixes that. A narrower right-angle jack does: KiCad's `Jack_3.5mm_CUI_SJ1-3533NG_Horizontal` (9.3 mm,
  same T/R/S pins) or `Jack_3.5mm_PJ320E_Horizontal` (8.2 mm). Changing the jack is a schematic and BOM
  change (`FP_JACK` and `JACK_SJ1` in `hat/circuit.py`, with an LCSC number checked on JLCPCB), then
  moving J2–J6 in the board.
- SW1's library footprint puts its own pads 0.10 mm and 0.15 mm from its locating holes, under the
  0.25 mm hole clearance. JLCPCB's minimum from a non-plated hole to copper is 0.2 mm. Check with
  JLCPCB, or pick a button footprint without that.

Until both are settled, `fab.sh` stops at the rule check.

### Route it

For someone new to KiCad. Open `apps/hat/kicad/meatgeek-hat.kicad_pro` in KiCad 9 or later, then the
PCB Editor.

Already done: the board shape, the holes, the Pi header, the jacks, the button and LED, the vent, the
design rules, the net classes, and every part loaded with its connections.

Left to do:

1. Settle the open problem above first.
2. Place the parts waiting right of the board: select one and press `M` to move it, `R` to rotate it.
   Keep each **Port**'s parts (Rn, Rn+1, Cn, Dn, see the Port table) near its jack and the MCP3008,
   C1–C4 and FB1 near U1. Nothing may go inside the vent's rule area (the hatched rectangle). The thin
   lines from pad to pad show what connects to what.
3. Route: press `X` and click from pad to pad. Use the front (`F.Cu`) for most tracks and switch to the
   back (`B.Cu`) with `V`, which drops a via. Track widths come from the net classes on their own.
4. Pour ground: draw a zone (`Ctrl+Shift+Z`) over the whole board on `B.Cu` on net `GND`, then press `B`
   to fill it. Keep it clear of the analog tracks where you can.
5. Inspect > Design Rules Checker > Run DRC. Done when it reports no errors and 0 unconnected items.
6. Run `apps/hat/fab.sh` and upload its files to JLCPCB (below).

## Fab files

```sh
apps/hat/fab.sh
```

It runs the design rule check (with schematic parity) and stops on any error, an unrouted connection
included. Then it writes `build/fab/`: `meatgeek-hat-gerbers.zip` (Gerbers for both copper, mask, paste
and silkscreen layers and the outline, the Excellon drill file and its map), `meatgeek-hat-cpl.csv`
(`Designator,Mid X,Mid Y,Layer,Rotation`, millimetres from the board's bottom-left corner) and
`meatgeek-hat-bom.csv`. JLCPCB assembles surface-mount parts on the top side only (#383), so both list
only those: the BOM is `bom/meatgeek-hat-bom.csv` (which `check.sh` exports) narrowed to the parts in
the CPL. The through-hole parts, J1 on the underside, J2–J9 and JP1, are soldered by hand. On
JLCPCB: upload the zip, choose 2 layers and 1.6 mm, turn on assembly, and give it the BOM and the CPL.
Check every part's rotation in JLCPCB's preview; their footprints' zero angle differs from KiCad's for
some parts. `ALLOW_UNROUTED=1 apps/hat/fab.sh` writes the files even with unrouted connections, for a
look before routing; any other rule error still stops it.

## Installing the tools

Python 3.10 or later (standard library only) and KiCad 9 or later, which provides `kicad-cli`.
`fab.sh` also needs `zip` (preinstalled on macOS and most Linux systems).

- macOS: `brew install --cask kicad` (puts `kicad-cli` on the PATH). The tracer was checked with
  KiCad 10.0.8, the version Homebrew ships; the generated files use KiCad 9's format.
- Ubuntu: `sudo add-apt-repository ppa:kicad/kicad-9.0-releases && sudo apt install kicad`.
- `layout.py` needs KiCad's Python and its `pcbnew` module: on macOS
  `/Applications/KiCad/KiCad.app/Contents/Frameworks/Python.framework/Versions/Current/bin/python3`, on
  Ubuntu the system `python3`. Nothing else here does.
- Elsewhere, point `KICAD_CLI` at the binary: `KICAD_CLI=/path/to/kicad-cli apps/hat/check.sh`.

The ERC needs no KiCad libraries: every symbol is defined in `hat/circuit.py`. Footprints name the
standard KiCad footprint libraries; `layout.py` reads them from the KiCad install
(`KICAD10_FOOTPRINT_DIR` overrides the path), and the board file carries a copy of each footprint.

## Circuit

Pin map, as built (Pi 4 header, J1). The netlist test asserts every row.

| Function | BCM GPIO | Physical pin | Goes to |
|---|---|---|---|
| SPI0 MOSI | 10 | 19 | MCP3008 DIN (U1 pin 11); e-ink DIN (J9 pin 3) |
| SPI0 MISO | 9 | 21 | MCP3008 DOUT (U1 pin 12) |
| SPI0 SCLK | 11 | 23 | MCP3008 CLK (U1 pin 13); e-ink CLK (J9 pin 4) |
| SPI0 CE0 | 8 | 24 | MCP3008 CS/SHDN (U1 pin 10) |
| SPI0 CE1 | 7 | 26 | e-ink CS (J9 pin 5) |
| e-ink DC | 25 | 22 | J9 pin 6 |
| e-ink RST | 17 | 11 | J9 pin 7 |
| e-ink BUSY | 24 | 18 | J9 pin 8 |
| I2C1 SDA | 2 | 3 | Q1 source; Q1 drain to display SDA (J8 pin 3) |
| I2C1 SCL | 3 | 5 | Q2 source; Q2 drain to display SCL (J8 pin 4) |
| Button | 5 | 29 | SW1 to GND; the Pi's internal pull-up, active low |
| Status LED | 6 | 31 | R13 470Ω, D6 anode; D6 cathode to GND; active high |
| ID_SD / ID_SC | 0 / 1 | 27 / 28 | U2 SDA / SCL (not populated) |
| 3.3V | | 1, 17 | FB1 to the analog rail; BSS138 gates; jumper JP1 pin 3; e-ink VCC; EEPROM |
| 5V | | 2, 4 | jumper JP1 pin 1 only |
| GND | | 6, 9, 14, 20, 25, 30, 34, 39 | ground |

Every other header pin (7, 8, 10, 12, 13, 15, 16, 32, 33, 35–38, 40) is no-connect.

- Analog 3.3V (`+3V3A`): the Pi's 3.3V through FB1 (600Ω at 100MHz), with C1 10µF and C2 100nF to
  ground. It feeds the divider tops, the MCP3008's VDD and VREF (each decoupled with 100nF, C3 and C4)
  and the spare header.
- **Ports**: five copies of one circuit, built by `port()` in `hat/circuit.py`. `+3V3A` → 1kΩ 0.1% →
  tip node (jack tip) → 1kΩ → ADC channel, with 100nF from the channel to ground, and a 3.3V ESD/TVS
  diode from the tip to ground. Ring and sleeve are on ground, so a mono plug works. The Pt1000 sits
  from tip to ground (ADR 0002).

  | Port | Jack | Divider | Series | Filter cap | TVS | ADC |
  |---|---|---|---|---|---|---|
  | **Smoker Port** (SMOKER) | J2 | R1 | R2 | C5 | D1 | CH0 |
  | **Food Port** 1 (FOOD 1) | J3 | R3 | R4 | C6 | D2 | CH1 |
  | **Food Port** 2 (FOOD 2) | J4 | R5 | R6 | C7 | D3 | CH2 |
  | **Food Port** 3 (FOOD 3) | J5 | R7 | R8 | C8 | D4 | CH3 |
  | **Food Port** 4 (FOOD 4) | J6 | R9 | R10 | C9 | D5 | CH4 |

- Spare ADC header J7 (1x5): 1 CH5, 2 CH6, 3 CH7, 4 `+3V3A`, 5 GND. Nothing else touches CH5–CH7.
- I2C display header J8 (1x4): 1 GND, 2 VCC, 3 SDA, 4 SCL, the common backpack order. VCC comes only
  from jumper JP1 (1x3): a shunt on pins 1–2 gives 5V, on 2–3 the Pi's 3.3V. Without a shunt the display
  gets no power. Q1 and Q2 (BSS138) shift SDA and SCL: gate on the Pi's 3.3V, source on the Pi side
  (no pull-up on the board: the Pi 4 has 1.8kΩ to 3.3V), drain on the display side, with R11 and R12
  10kΩ to the selected VCC. A 5V backpack never puts 5V on the Pi's pins.
- E-ink header J9 (1x8), Waveshare's order: 1 VCC (the Pi's 3.3V), 2 GND, 3 DIN, 4 CLK, 5 CS (CE1),
  6 DC, 7 RST, 8 BUSY.
- Button SW1: a side-push (right-angle) tactile switch from GPIO5 to ground. The layout sets it back
  from the board edge so it is recessed.
- Status LED D6 (red, 0603): GPIO6 → R13 470Ω → anode; cathode to ground. About 3mA at 3.3V.
- HAT ID EEPROM U2 (24C32, SOIC-8), address 0x50 (A0–A2 to ground), VCC on the Pi's 3.3V with C10
  100nF. R14 and R15 (3.9kΩ) pull ID_SD and ID_SC up; R16 (10kΩ) pulls WP up, so the EEPROM is
  write-protected until WP (U2 pin 7) is tied to ground to program it. U2, R14, R15, R16 and C10 are
  marked not populated (DNP): they are in the schematic and the netlist, and left out of the BOM.

## Parts

Every part has an LCSC number and its JLCPCB class in the schematic's `LCSC` and `JLC Class` fields,
the not-populated EEPROM parts included, so a later revision can just populate them. The numbers were
checked against JLCPCB's parts search on 2026-11-30. Basic parts: C1 (C15850), C2–C10 (C14663), FB1
(C1002), R2, R4, R6, R8, R10 (C21190), R11, R12, R16 (C25804), R13 (C23179), R14, R15 (C23018) and
D6 (C2286). Extended parts, and why:

| Ref | Part | LCSC | Why Extended |
|---|---|---|---|
| U1 | Microchip MCP3008-I/SL, SOIC-16 | C1520159 | The ADC the spec and the controller use; JLCPCB lists it as Extended |
| R1, R3, R5, R7, R9 | Fenghua TD03G1001BT, 1kΩ 0.1% 25ppm thin film, 0603 | C666921 | Basic resistors are 1%; the divider needs 0.1% so the **Ports** read alike |
| D1–D5 | onsemi ESD5Z3.3T1G, SOD-523 | C61148 | JLCPCB's Basic library has no 3.3V ESD or TVS diode (searched for TVS, ESD, PESD and SMF on 2026-11-30). This is a common 3.3V unidirectional one with large stock |
| Q1, Q2 | BSS138, SOT-23 | C78284 | The spec names the BSS138, and no BSS138 is Basic. The Basic 2N7002 has a gate threshold up to 2.5V, too close to the 3.3V gate drive |
| SW1 | Alps SKRTLAE010, side-push tactile, SMD | C110293 | The spec asks for a right-angle button; the Basic tactile switch the search found (XKB TS-1088-AR02016, C720477) is top-push |
| J2–J6 | CUI SJ1-3523N, 3.5mm stereo right-angle through-hole | C20182914 | Jacks are never Basic. Through-hole, so the builder may solder it instead |
| J1 | BOOMELE 2.54-2*20P female socket, through-hole | C5124634 | Headers are never Basic. Its 8.5mm height suits a stacking spacer; the layout task confirms the 11mm standoff fit |
| J7, J8, J9, JP1 | HX PZ2.54 1x5, 1x4, 1x8, 1x3 pin headers, through-hole | C32713271, C32713270, C32713274, C32713269 | Headers are never Basic. One family with large stock; the builder may solder them instead |
| U2 (DNP) | Microchip AT24C32D-SSHM-T, SOIC-8 | C60583 | Not populated. The 24C32 the spec names; no EEPROM is Basic |

Order a 2.54mm shunt for JP1 with the boards (for example C100114); it is not placed on the board.

The spec asks for a low-capacitance diode, and D1–D5's 105pF is not low. It matters little here: each
diode sits on a tip node, and the 100nF filter behind that node is far larger.

SW1's footprint has two mounting pads (`MP`) the symbol does not carry; they are mechanical and stay
unconnected.
