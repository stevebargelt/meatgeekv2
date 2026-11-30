# MeatGeek HAT

A printed board that plugs onto a Raspberry Pi 4's 40-pin header and replaces the hand-wired
**Device**: the MCP3008 ADC, the probe circuits and the **Port** jacks. The full spec is issue #383.

This is the tracer bullet (#385): the Pi 4 header, the MCP3008, the analog 3.3V rail and one **Port**,
the **Smoker Port**, from schematic code to a checked netlist and a JLCPCB BOM. The **Food Ports**,
display headers, button, LED and EEPROM follow.

Like `apps/ios`, this is not an Nx project, and CI does not run it yet.

## Layout

| Path | What it is |
|---|---|
| `hat/circuit.py` | The schematic, as code: symbols, parts with LCSC numbers, and the net of every pin |
| `hat/kicad.py` | Writes the circuit as a KiCad 9 symbol library and schematic |
| `hat/sexpr.py` | Small S-expression reader the test uses on the netlist |
| `generate.py` | Writes `kicad/` from `hat/circuit.py` |
| `kicad/` | The generated KiCad project. Opens in KiCad 9 or later. Do not edit the schematic by hand |
| `tests/test_netlist.py` | Parses the netlist KiCad exports and asserts every connection in the spec |
| `bom/meatgeek-hat-bom.csv` | The JLCPCB BOM, exported from the schematic by `kicad-cli` |
| `check.sh` | The one command (below) |

The schematic joins each pin to its net with a label on the pin's end, so it reads as a list of
labelled parts rather than a wired drawing. Connectivity is exactly what `hat/circuit.py` says.

## The command

```sh
apps/hat/check.sh
```

It regenerates the schematic and netlist, runs the netlist test, runs `kicad-cli`'s electrical rules
check (failing on any error) and writes the BOM. Build outputs (`build/meatgeek-hat.net`,
`build/erc.rpt`) are not committed; the schematic, symbol library and BOM are, so commit them after a
change to `hat/circuit.py`. To run only the test against an existing netlist:
`python3 -m unittest discover -s apps/hat/tests` (from the repo root, after `check.sh` has run once).

## Installing the tools

Python 3.10 or later (standard library only) and KiCad 9 or later, which provides `kicad-cli`.

- macOS: `brew install --cask kicad` (puts `kicad-cli` on the PATH). The tracer was checked with
  KiCad 10.0.8, the version Homebrew ships; the generated files use KiCad 9's format.
- Ubuntu: `sudo add-apt-repository ppa:kicad/kicad-9.0-releases && sudo apt install kicad`.
- Elsewhere, point `KICAD_CLI` at the binary: `KICAD_CLI=/path/to/kicad-cli apps/hat/check.sh`.

The ERC needs no KiCad libraries: every symbol is defined in `hat/circuit.py`. Footprints name the
standard KiCad footprint libraries, which the layout (a hand task in the KiCad GUI) needs.

## Circuit so far

Pin map, as built (Pi 4 header, J1):

| Function | BCM GPIO | Physical pin | Goes to |
|---|---|---|---|
| SPI0 MOSI | 10 | 19 | MCP3008 DIN (pin 11) |
| SPI0 MISO | 9 | 21 | MCP3008 DOUT (pin 12) |
| SPI0 SCLK | 11 | 23 | MCP3008 CLK (pin 13) |
| SPI0 CE0 | 8 | 24 | MCP3008 CS/SHDN (pin 10) |
| 3.3V | | 1, 17 | ferrite bead FB1 to the analog rail |
| 5V | | 2, 4 | nothing yet (display jumper, later) |
| GND | | 6, 9, 14, 20, 25, 30, 34, 39 | ground |

Every other header pin is no-connect for now.

- Analog 3.3V (`+3V3A`): the Pi's 3.3V through FB1 (600Ω at 100MHz), with C1 10µF and C2 100nF to
  ground. It feeds the divider top and the MCP3008's VDD and VREF, each decoupled with 100nF (C3, C4).
- **Smoker Port** (J2, ADC CH0): `+3V3A` → R1 1kΩ 0.1% → tip node (J2 tip) → R2 1kΩ → CH0, with C5
  100nF from CH0 to ground. D1, a 3.3V ESD/TVS diode, goes from the tip to ground. Ring and sleeve are
  on ground, so a mono plug works. The Pt1000 sits from tip to ground (ADR 0002).
- MCP3008 CH1–CH7 are no-connect until the **Food Ports** and the spare header are drawn.

## Parts

Every part has an LCSC number and its JLCPCB class in the schematic's `LCSC` and `JLC Class` fields.
The numbers were checked against JLCPCB's parts search on 2026-11-30. Basic parts: C1 (C15850),
C2–C5 (C14663), FB1 (C1002), R2 (C21190). Extended parts, and why:

| Ref | Part | LCSC | Why Extended |
|---|---|---|---|
| U1 | Microchip MCP3008-I/SL, SOIC-16 | C1520159 | The ADC the spec and the controller use; JLCPCB lists it as Extended |
| R1 | Fenghua TD03G1001BT, 1kΩ 0.1% 25ppm thin film, 0603 | C666921 | Basic resistors are 1%; the divider needs 0.1% so the **Ports** read alike |
| D1 | onsemi ESD5Z3.3T1G, SOD-523 | C61148 | JLCPCB's Basic library has no 3.3V ESD or TVS diode (searched for TVS, ESD, PESD and SMF on 2026-11-30). This is a common 3.3V unidirectional one with large stock |
| J2 | CUI SJ1-3523N, 3.5mm stereo right-angle through-hole | C20182914 | Jacks are never Basic. Through-hole, so the builder may solder it instead |
| J1 | BOOMELE 2.54-2*20P female socket, through-hole | C5124634 | Headers are never Basic. Its 8.5mm height suits a stacking spacer; the layout task confirms the 11mm standoff fit |

The spec asks for a low-capacitance diode, and D1's 105pF is not low. It matters little here: D1 sits on the
tip node, and the 100nF filter behind that node is far larger.
