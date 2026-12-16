# Soldering and bringing up the HAT

A checklist for the bench. Work down it in order and tick each box. Every part you solder has its own
numbered step. `tests/test_soldering.py` checks the step list, the parts and the GND pin numbers in
this guide against the board file, `kicad/meatgeek-hat.kicad_pcb`.

Words used below:

- **Top**: the side with the chip (U1), the small parts and the white labels (SMOKER, FOOD 1, ...).
  `images/board-top.png` shows it.
- **Underside**: the other side. Its only label is "J1". `images/board-bottom.png` shows it, seen from
  below, so left and right are swapped compared to the top render.
- **Pin 1**: on every header the pin-1 pad is the **square** one; the others are round.
- `images/board-copper.png` draws the copper of both sides (front red, back blue), for when you need to
  follow a track.

Every part except J1 sits on the top and is soldered from the underside. **J1 is the exception: its
body goes on the underside, and you solder its pins on the top.**

## 1. Before soldering

### What arrives from JLCPCB

The boards come with the surface-mount parts already soldered on the top. The through-hole parts do
not come with them: buy them separately (the README's [Hand-soldered parts](README.md#hand-soldered-parts)
list), with the jumper cap and four M2.5 × 11 mm standoffs.

- [ ] Get a magnifier or a phone camera zoomed in, and good light.
- [ ] **U1 faces the right way.** U1 is the 16-pin chip right of the four vent slots. Its pin 1 is
      marked by a dot moulded into the chip's corner and a small white triangle printed beside that
      pin. Both are at the **lower-left** corner of the chip, looking at the top with the jacks' edge
      toward you, the pin nearest C2. Compare with `images/board-top.png`.
- [ ] **No solder bridges on U1.** Look along both rows of 8 pins. Each pin has its own blob of
      solder, with clean board between neighbours. A silver line joining two pins is a bridge.
- [ ] **Every surface-mount part is there**: C1 to C9, R1 to R13, R17, D1 to D6, Q1, Q2, FB1 and U1.
      Compare with `images/board-top.png`; each one sits on its pads, square, with no tombstone (a
      part standing on one end).
- [ ] **These pads stay empty**, on purpose: U2, R14, R15, R16 and C10 (the HAT ID memory, not fitted).

If U1 is turned the wrong way, has a bridge, or a part is missing, do not power the board: send JLCPCB
a photo and ask for a fix or a replacement.

### The no-solder short check

Do this before you solder anything. It looks for a short between the Pi's supply pins, or between a
supply and ground, that would hurt the Pi or U1. It needs only a meter that reads resistance (Ω).

**Finding the pins.** J1's holes are the two rows of 20 along the long edge, by the corner hole H1.
Pin 1 is the **square** pad, at the end of the rows nearest H1, in the row away from the board's edge.
The odd pins (1, 3, 5, ...) run along that inner row, the even pins (2, 4, 6, ...) along the row nearest
the edge, both counting away from H1. So pin 2 is the edge-row pad right beside pin 1, and pin 6 is the
third pad of the edge row, counting from the H1 end.

**Setting up the meter.**

- [ ] The HAT is off the Pi, with nothing plugged into it: no probe in a Port, no cap on JP1.
- [ ] Set the meter to Ω, at its lowest range or auto. Red lead in the VΩ socket, black in COM.
- [ ] Touch the probes together: the meter reads about 0 Ω (under 1 Ω or so). That is what a short
      looks like. Apart, it shows over-range (`OL`, or a lone `1` at the left on older meters).

**The three pairs.** Red probe on the first pin, black on the second. Hold each pair for about 5
seconds and watch the number.

- [ ] J1 pin 2 (5V) to pin 6 (GND).
- [ ] J1 pin 1 (3V3) to pin 6 (GND).
- [ ] J1 pin 2 (5V) to pin 1 (3V3). This is the worst short: it would put 5V into U1's 3.3V supply.

**Reading each one.**

- Under about 10 Ω and steady: a **short**. Stop, and do not plug the board onto a Pi.
- A number that climbs, through the ranges, up to over-range: **fine**. That is the board's
  capacitors charging from the meter. On the highest ranges it can take up to a minute to get there;
  you need not wait: a number still rising after the 5 seconds, past 10 Ω, is a pass.
- Over-range at once and staying there: **fine**.
- On a manual-range meter: when a range shows over-range, step up to the next range and look again,
  up to the highest. A pass is over-range, or a reading in the MΩ still rising, on the highest range.

What each pair should read, from the circuit (`hat/circuit.py`). No resistor sits across any of them,
so none should settle on a steady value:

| Pair       | What sits across it                                                                                                                                                                                               | Expect                            |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| 5V to GND  | Nothing: 5V reaches only J1 and JP1, and JP1 has no cap                                                                                                                                                           | Over-range at once                |
| 3V3 to GND | About 11 µF of capacitors (C1 to C4 on the rail, C5 to C9 behind each Port's resistors), U1's supply pins, and each Port's 1 kΩ to its tip node, which reaches GND only through its TVS diode (D1 to D5), blocked | Climbs to over-range (or many MΩ) |
| 5V to 3V3  | Nothing: JP1 has 5V on pin 1 and 3V3 on pin 3, and its cap joins the middle pin to one of them, never both; only a solder bridge could join them                                                                  | Over-range at once                |

Two steady readings that are not a fault:

- 3V3 to GND reads a steady **2.1 kΩ**: a Probe is plugged into a Port (that Port's 1 kΩ plus the
  Probe's 1.1 kΩ or so at room temperature). Unplug it and repeat. Two Probes read about half that.
- 3V3 to GND reads a steady few hundred Ω to a few kΩ with the probes swapped (black on 3V3): the TVS
  diodes conduct that way round. Put red back on 3V3 and repeat.

Any other steady value, from 10 Ω up into the kΩ, is not the board as designed: look as below before
you power anything.

Alternative, if your meter has a continuity beep: run the three pairs on it first; a steady beep is a
short, and one short chirp as the probes touch is the capacitors charging. Then do the Ω steps above.

If a pair reads as a short, or a steady value it should not:

- 5V to GND: the 5V track runs from J1's pins 2 and 4 to JP1's pin 1 (top left, marked 5V). Look at
  those pads for solder or debris joining them to the ground copper around them.
- 3V3 to GND: look for a bridge on U1 (pins 15 and 16 are its supply, pins 9 and 14 ground), on FB1,
  C1, C2, C3 and C4 beside it, and on Q1 and Q2 by J1.
- 5V to 3V3: look between J1's pins 1 and 2, and between JP1's three pads (pin 1 is 5V, pin 3 is 3V3).
- If you find nothing, the fault is inside the board: send JLCPCB the measurement and a photo.

### Tools and settings

- Iron with a temperature setting, and a **chisel tip of about 2 mm**. A fine conical tip cannot heat
  the ground pins.
- **Normal pins: 330 °C** with leaded solder (63/37), **350 °C** with lead-free.
- **Solid-ground pins (J1 and J9, named in their steps): 380 to 400 °C**, and hold the iron on for 3 to
  5 seconds before you feed the solder. These pads join the board's ground copper directly, which draws
  the heat away.
- Solder: 0.5 to 0.8 mm rosin-core wire. Leaded 63/37 is the easier one to use.
- Flux: a no-clean flux pen. A dab on each row of pads before you solder.
- Also: side cutters, desoldering wick, isopropyl alcohol and an old toothbrush to clean off flux, and
  Blu-Tack or masking tape to hold a part while the board is upside down.

## 2. The minimum build: sanity check first

Solder only J1 and the SMOKER jack, then prove the board works on the Pi before you go on. A fault is
far easier to find with two parts fitted than with eleven.

### Before step 1: the Pi

The Pi must already run the MeatGeek services (the [device runbook](../../docs/devices/runbook.md)
onboards it). On the Pi:

- [ ] `systemctl is-active meatgeek-controller` prints `active`.
- [ ] `journalctl -u meatgeek-controller -n 200 --no-pager | grep divider` shows
      `"divider":"probe-low"`. That's right for the HAT. If it shows `probe-high`, this Pi was the
      hand-wired Device: delete its drop-in as the runbook's
      [divider section](../../docs/devices/runbook.md#the-hand-wired-device-divider-probe-high) says
      (`sudo rm /etc/systemd/system/meatgeek-controller.service.d/divider.conf`, then
      `sudo systemctl daemon-reload` and `sudo systemctl restart meatgeek-controller`).
- [ ] Shut the Pi down (`sudo poweroff`) and unplug its power before you fit or remove the HAT, every
      time.

### Step 1: J1, the Pi header socket, on the UNDERSIDE

> **J1 GOES ON THE UNDERSIDE.** The black 2 × 20 socket sits on the side **without** the chip, and its
> pins poke up through the top, where you solder them. Fitted on the top, the HAT cannot reach the Pi,
> and 40 pins are hard to remove.

- Silkscreen: "J1", printed on the underside only.
- Joints: 40.
- Pin 1: the square pad, at the end by the corner hole H1, in the row away from the board edge. The
  socket itself has no pin 1 and fits either way round.
- **J1's GND pins: 6, 9, 14, 20, 25, 30, 34 and 39.** These eight join the ground copper solid: use the
  hotter iron and the longer dwell from [Tools and settings](#tools-and-settings).

Keep it straight and square by letting the Pi hold it:

- [ ] Screw the four 11 mm standoffs onto the Pi (powered off and unplugged).
- [ ] Push the socket fully down onto the Pi's 40-pin header.
- [ ] Lower the HAT, top side up, onto the standoffs so the socket's pins come up through J1's holes.
      Screw the HAT down. The socket's body now sits flat against the HAT's underside.
- [ ] Tack two corner pins only: pin 1 and pin 40 (neither is a ground pin, so a normal iron does
      it). Keep flux and solder off the Pi.
- [ ] Unscrew the HAT and lift it straight off, socket and all. Look along the socket from the side: its
      body touches the board along its whole length. If not, reheat one tack, press it down, let it
      cool.
- [ ] Solder the other 38 pins, off the Pi. Do the eight GND pins last, at the higher temperature.
- [ ] Mind the surface-mount parts near the pins on the top (JP1, Q1, Q2 and the empty U2 pads): keep
      the iron's side off them.
- [ ] Repeat [the no-solder short check](#the-no-solder-short-check), all three pairs, with the meter
      on the tips of J1's pins 1, 2 and 6 where they come through the top. The pins sit where the pads
      were: pin 1 at the square pad by H1. Same readings, same pass.

#### Checks after step 1

Fit the HAT on the Pi with the standoffs and screws, plug the Pi in, and wait for it to boot (about a
minute). Then over ssh:

- [ ] **It boots.** You can ssh in as before, and the Pi's red power LED stays on. Touch U1 with a
      fingertip after a minute: barely warm or cool. Hot means a fault: power off.

**The status LED (D6).** D6 is the small LED on the left edge, labelled LED. Nothing in this
repository drives it. Raspberry Pi OS's own `pinctrl` tool does (D6 is on GPIO6, active high):

- [ ] `pinctrl set 6 op dh` → D6 lights red.
- [ ] `pinctrl set 6 op dl` → D6 goes out.

**The MCP3008 answering on SPI.** Nothing in this repository reads the ADC's raw values, and SPI has
no acknowledge, so `ADC read failed` alone cannot show that U1 answers. What you can check now:

- [ ] `ls /dev/spidev0.0` prints the path (SPI is on).
- [ ] `journalctl -u meatgeek-controller --since "2 min ago" --no-pager | grep -c "ADC read failed"`
      prints `0`.

**The open-Port readings.** With no probe plugged in:

- [ ] `curl -s http://localhost:3000/api/robots/MeatGeekBot/commands/get_temps` prints
      `{"result":"{\"smokerTemp\":null,\"food1Temp\":null,\"food2Temp\":null,\"food3Temp\":null,\"food4Temp\":null}"}`.
      Pass: all five `null`. An open Port reads full scale, which the controller treats as no
      reading.
- [ ] `journalctl -u meatgeek-controller -n 20 --no-pager | grep "probe window"` prints a few lines,
      one every 5 seconds. Pass: `"temp":null` for each of Smoker and Food1 to Food4 on every line.
      `resAverageQueue` does not have to be 0: it may be 0, or jump from line to line between
      multiples of about 10,323 (10323, 20646, and so on; the first HAT showed up to 72262, and a
      higher multiple passes too). An open Port reads full scale, 1023, with
      an occasional 1022; one 1022 is about 1.02 MΩ through the divider, and averaged over the
      window's 99 samples it adds about 10,323. A line from a healthy board:
      `"Smoker":{"resAverageQueue":41292.92929292929,"temp":null},"Food1":{"resAverageQueue":30969.696969696968,"temp":null}`.
- [ ] **U1 answers.** Across those lines, at least one Port's `resAverageQueue` changes (for
      example 0, then 51616.16, then 20646.46). That one-count flicker is the ADC's own noise, so it
      shows U1 is converting. A missing or dead U1 reads one fixed number every time. If every Port
      shows the same value on every line, run the command again a minute later; still fixed, see
      [if a later check fails](#if-a-later-check-fails-re-check-these). The probe check after step 2
      is the full proof: only a working ADC turns a probe into a room-temperature reading.

### Step 2: J2, the SMOKER Port jack

- Silkscreen: "SMOKER" above it, "J2" by it. The first jack from the left, on the top.
- Joints: 3 (tip, ring and sleeve). Ring and sleeve are ground, but with the normal relief: normal
  heat.
- Orientation: the three flat tabs fit the three slots one way only. The barrel points out over the
  board edge, past the outline printed for the body.
- Care: the footprint has no separate mounting lugs. **The three tabs are the only thing holding the
  jack against every plug pushed in**, so fill each slot completely, all the way round the tab.
- [ ] Push the jack fully down, its body flat on the board and square to the edge. Tape it if the
      board is upside down.
- [ ] Solder one tab, check it is still flat and square, reheat to fix if needed, then the other two.

#### Checks after step 2

Power off, fit the HAT, power on, wait a minute.

- [ ] **A probe at room temperature.** Plug a probe into SMOKER and wait 10 seconds. Then
      `curl -s http://localhost:3000/api/robots/MeatGeekBot/commands/get_temps`. Pass: `smokerTemp` is
      within about 5 °F of a room thermometer (most rooms: 60 to 80), and the other four are `null`.
- [ ] `journalctl -u meatgeek-controller -n 20 --no-pager | grep "probe window"`: Smoker's
      `resAverageQueue` is about 1,080 to 1,100 (Ω: a PT1000 at room temperature, 69 to 78 °F; about
      2 Ω lower for each °F colder) and its `temp` is near the room's °F, steady from line to line.
      The first HAT's probe read `"resAverageQueue":1085.4,"temp":71.47` at room temperature. The
      open Ports still read `"temp":null`.
- [ ] Hold the probe's tip in your hand for 30 seconds and run `get_temps` again: `smokerTemp` has
      risen.
- [ ] Unplug the probe, wait 10 seconds: `smokerTemp` is `null` again.

All four pass: the board, J1, U1 and the SMOKER circuit work. Go on.

## 3. The rest, in order

The four Food Port jacks next: they are what the Device needs. The rest are optional; fit them for
the feature they give:

- JP1 and J8: the I2C display, the controller's 20 × 4 LCD. JP1 and its jumper cap power it.
- J9: an e-ink display (Waveshare pin order). Nothing in this repository drives one yet.
- J7: the spare ADC channels CH5 to CH7. Nothing in this repository reads them yet.
- SW1: the button. Nothing in this repository reads it yet.

### Step 3: J3, the FOOD 1 Port jack

The same as [step 2](#step-2-j2-the-smoker-port-jack): label "FOOD 1", second jack from the left, on
the top, 3 joints, tabs fill their slots, body flat and square to the edge.

### Step 4: J4, the FOOD 2 Port jack

The same: label "FOOD 2", the third jack, on the top, 3 joints.

### Step 5: J5, the FOOD 3 Port jack

The same: label "FOOD 3", the fourth jack, on the top, 3 joints.

### Step 6: J6, the FOOD 4 Port jack

The same: label "FOOD 4", the last jack on the right, on the top, 3 joints. Lay a ruler along the five
jacks' fronts: all five sit on the edge in a straight line.

#### Checks after steps 3 to 6

- [ ] Plug the probe into each Food Port in turn, waiting 10 seconds each time. Run `get_temps`. Pass:
      that Port's temperature (`food1Temp` for FOOD 1, and so on) reads room temperature, like the
      Smoker did, and the Ports without the probe read `null`.

For the headers below: cut each from the 1 × 40 strip with side cutters, in the notch after the last
pin you need, and smooth the cut end with a file. The short ends of the pins go through the board; the
black plastic sits on the top and the long pins point up. Tack one end pin, check that the header
stands upright and its plastic is flat on the board, reheat to fix if needed, then solder the rest.

### Step 7: J7, the spare ADC header

- Silkscreen: "J7" and the pin names CH5, CH6, CH7, 3V3, GND, on the right-hand edge below J9.
- Side: top. Joints: 5.
- Pin 1: the square pad, at CH5, the end nearest J9.
- Care: none; pin 5 is ground with the normal relief.
- [ ] Check, with the HAT on the running Pi: the meter in DC volts across J7's pins 4 (3V3) and 5
      (GND) reads 3.2 to 3.4 V.

### Step 8: J8, the I2C display header

- Silkscreen: "J8" and the pin names GND, VCC, SDA, SCL, on the left-hand edge below the LED.
- Side: top. Joints: 4.
- Pin 1: the square pad, at GND, the end nearest the LED.
- Care: none; pin 1 is ground with the normal relief. The display gets no power until JP1 is fitted
  (next but one).

### Step 9: J9, the e-ink display header

- Silkscreen: "J9" and the pin names VCC, GND, DIN, CLK, CS, DC, RST, BUSY, on the right-hand edge,
  upper half.
- Side: top. Joints: 8.
- Pin 1: the square pad, at VCC, the end nearest J1.
- **J9's GND pin: 2.** It joins the ground copper solid like J1's: hotter iron, longer dwell. Tack
  pin 8 first, not pin 2.
- [ ] Check, with the HAT on the running Pi: J9's pins 1 (VCC) and 2 (GND) read 3.2 to 3.4 V.

### Step 10: JP1, the display supply jumper

- Silkscreen: "JP1", with "5V" at one end and "3V3" at the other, top left, just below J1.
- Side: top. Joints: 3.
- Pin 1: the square pad, under "5V", the end nearest J1's pin 2.
- Care: none; it has no ground pin.
- [ ] Put the jumper cap on: pins 1 and 2 (the 5V end) for a 5 V display (most 20 × 4 LCD backpacks),
      pins 2 and 3 for a 3.3 V one. With no cap, J8 has no power.
- [ ] Check, with the HAT on the running Pi and no display plugged in: J8's pins 2 (VCC) and 1 (GND)
      read 5 V with the cap on the 5V end, 3.3 V on the 3V3 end.
- [ ] With the Pi off, plug the LCD's backpack into J8, matching GND, VCC, SDA, SCL. Power on. Pass:
      within a minute the LCD shows the Food Ports on its first two lines and the Smoker on the third
      (`unplg` with no probe in it). A lit backlight with blank text usually needs the backpack's
      contrast screw turned.

### Step 11: SW1, the button

- Silkscreen: "SW1", with "BTN" above it, on the left-hand edge.
- Side: top. Joints: 4: two pins and two larger mounting pegs. The pegs are plated, so solder them too;
  they hold the switch against each press.
- Orientation: it fits one way only, the pegs in the two large holes. The plunger points out to the
  left-hand edge.
- Care: a right-angle switch: press it down until its body sits **flush** on the board, before you
  solder, and keep it pressed while you tack the first peg. Tilted, the plunger misses the case's
  button. Pin 2 is ground with the normal relief.
- [ ] Check, with the HAT on the running Pi: `pinctrl set 5 ip pu`, then `pinctrl get 5` shows `| hi`;
      hold the button down and run `pinctrl get 5` again: it shows `| lo` (GPIO5, active low). The
      case's own button check is in [the case README](../case/README.md#check-the-button-wall-test-piece-on-the-soldered-hat).

## 4. Checks after each part, and how to spot a bad joint

### What a good joint looks like

- [ ] A smooth cone, wider at the pad, narrowing up the pin, with concave sides, like a small tent.
- [ ] It covers the pad's ring all the way round; no copper ring shows.
- [ ] Bright and shiny with leaded solder, satin with lead-free.
- [ ] Looking at the other side, solder has filled the hole.
- [ ] Clean board between neighbouring pins.

### What a bad joint looks like, and the fix

- A ball sitting on the pin, not flowing onto the pad: the pad was too cold. Add flux, heat the pad and
  pin together, feed a little solder.
- A grainy, dull, wrinkled surface: the part moved while it cooled. Reheat until it flows, keep still.
- A copper ring still showing, or a hole not filled: not enough heat. This is the usual fault on the
  solid-ground pins (J1's and J9's GND pins): hotter iron, hold longer.
- Two pins joined by solder: a bridge. Flux, then drag the clean iron between them, or lift it with wick.
- A big blob that hides the pin's shape: too much solder. Remove some with wick.

After each step: look at every joint of that part against the lists above, and clean off the flux.

### If a later check fails, re-check these

- The Pi does not boot, or its power LED goes off: unplug at once. Take the HAT off the Pi, unplug
  everything from it and take the cap off JP1, then repeat
  [the short check](#the-no-solder-short-check), all three pairs, on J1's pins 1, 2 and 6. Look for
  bridges on J1's pins and JP1's.
- Every Port stays `null` with a probe in, and no `ADC read failed`: U1 is not answering. Check J1's SPI
  pins 19, 21, 23 and 24, and its GND pins, then U1's pins for a bridge.
- With no probe in, every Port's `resAverageQueue` is the same fixed number on every `probe window`
  line, minute after minute: U1 may not be answering. The same checks as the line above.
- One Port stays `null`, or reads far from the others with the same probe: that jack's three joints,
  then the four small parts in the block behind it.
- D6 does not light: J1's pin 31 and its GND pins.
- The LCD stays blank: the jumper cap on JP1, J8's four joints, then Q1 and Q2 (the level shifters by
  J1), then J1's pins 3 and 5 (SDA and SCL).
- The button does not read `lo`: SW1's two pins (not the pegs), then R17 (between SW1 and the Pi), then J1's
  pin 29.
- An e-ink display does not respond: J9's eight joints, then J1's pins 11, 18, 19, 22, 23 and 26.
