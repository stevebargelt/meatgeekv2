# MeatGeek Device Controller

The hardware interface component of the MeatGeek V2 system, running on Raspberry Pi to monitor BBQ temperatures through RTD sensors.

## Overview

This Go application interfaces directly with hardware components to:

- Read temperatures from 5 RTD sensors (1 Smoker Probe + 4 food probes)
- Display real-time temperatures on an OLED, an LCD, or both
- Provide HTTP API endpoints for temperature data
- Support the existing MeatGeek V1 functionality while integrating with the V2 cloud system

## Hardware Components

- **Raspberry Pi**: Main computing platform
- **MCP3008 ADC**: Analog-to-digital converter for RTD sensors
- **RTD Sensors**: 5 resistance temperature detectors
- **Displays** (I2C bus 1, either or both, or none): the 2.42" 128 × 64 SSD1309 OLED on the
  HAT's display header J8, and the 20 × 4 LCD; see [Displays](#displays)
- **GPIO Pins**: Hardware control interface

## API Endpoints

The API is gobot's HTTP API on port 3000. The commands the data-pusher
and you care about:

- `GET /api/robots/MeatGeekBot/commands/get_status` - Complete device status
- `GET /api/robots/MeatGeekBot/commands/get_temps` - Temperature readings only
- `POST /api/robots/MeatGeekBot/commands/set_temperature_unit` with
  `{"temperatureUnit":"celsius"}` - the unit the displays show; see
  [Temperature unit](#temperature-unit). get_status stays in Fahrenheit.

Each answers `GET` (or `POST`) with `{"result": "<JSON string>"}`; the result is
a JSON-encoded string, not an object. **A request body is optional** for
get_status and get_temps; set_temperature_unit needs one, and answers
`{"result":"{\"error\":…}"}` without one. gobot
reads the body as the command's parameters and panics on an empty one, so the
controller supplies `{}` when a command request has none; the data-pusher sends
a plain `GET` with no body. Sending `{}` yourself works too. A panic in any
handler answers `500` with `{"error":"internal error"}` and one log line (method,
path, panic value); it never drops the connection.

```bash
curl http://localhost:3000/api/robots/MeatGeekBot/commands/get_status
```

The routes, commands and middleware live in `internal/deviceapi`, so the real
HTTP surface runs in tests without hardware. The probe loop lives in
`internal/controller` and the displays in `internal/display`, so they run in
tests with a fake ADC and fake displays; `main.go` only adds the hardware.

### Contract test

The get_status body is pinned by a golden file shared with the data-pusher:
`libs/api-interfaces/test-vectors/controller-get-status.json`.

- `internal/deviceapi/deviceapi_test.go` serves the real API with fixed
  temperatures, sends get_status exactly as the pusher builds it (body-less
  `GET` with a `traceparent`), and asserts `200` and the golden body byte for
  byte. It also covers the `{}` body, a panicking command answering `500`, and
  gobot's own API dropping the body-less `GET` (the bug this guards against).
- `apps/data-pusher/internal/collector/contract_test.go` serves the same file
  to the pusher's real collector and wire mapping and asserts the reading.

If you change the Status shape on purpose, regenerate the golden file with
`go test -tags testserver ./internal/deviceapi -run Golden -update` and update
the pusher side to match.

## Development

### Prerequisites

- Go 1.21 or later
- Make (for build orchestration)
- golangci-lint (for linting): `go install github.com/golangci/golangci-lint/cmd/golangci-lint@latest`
- goimports (for formatting): `go install golang.org/x/tools/cmd/goimports@latest`

### Building

```bash
# Local development build
make build

# Cross-compile for Raspberry Pi
make build-arm

# Cross-compile for Windows
make build-windows
```

### Development Server

```bash
# The mock controller API, no hardware needed
make dev
```

This runs `test-main.go` (build tag `testserver`): the real controller's HTTP
layer (`internal/deviceapi`) on http://localhost:3000, over made-up
temperatures (smoker 215–235 °F, Food 1 and 2 moving, Food Ports 3 and 4
empty). It serves the same two commands, in the same gobot envelope, so the
data-pusher can poll it:

- `GET /api/robots/MeatGeekBot/commands/get_status`
- `GET /api/robots/MeatGeekBot/commands/get_temps`

It does not run `main.go`, which needs the ADC and the LCD. `test_main_test.go`
(in `make test`) checks the mock's get_status against the golden file's shape.

### Testing

```bash
# Run all tests
make test
```

### Code Quality

```bash
# Lint code
make lint

# Format code
make format
```

### Deployment

This Makefile does not deploy. To get a build onto a Pi, follow the
[device runbook](../../docs/devices/runbook.md): `apps/data-pusher/deploy/onboard-pi.sh`
(`make deploy-to-pi PI_HOST=pi@<lan ip>` in `apps/data-pusher`) builds this controller,
installs it as `/usr/local/bin/meatgeek-controller` with
[its unit](../data-pusher/deploy/meatgeek-controller.service) (the `meatgeek` system user),
and restarts it. Run it again after pulling a newer build.

Onboarding puts only the binaries and units on the Pi, not this repo. There,
`systemctl status meatgeek-controller` and `journalctl -u meatgeek-controller -f` show the
service and its logs (`make status` and `make logs` run the same, if you have a checkout on the Pi).

### NX Integration

This project integrates with the NX monorepo through Make command orchestration:

```bash
# Via NX (recommended for monorepo development)
nx build device-controller      # Calls: make build
nx build-arm device-controller  # Calls: make build-arm
nx test device-controller       # Calls: make test
nx serve device-controller      # Calls: make dev

# Direct Make commands (useful for debugging)
cd apps/device-controller
make build
make dev
```

## Configuration

The controller parses one command-line flag:

- `--divider=probe-low|probe-high`: which side of the MCP3008 divider the
  **Probe** is on. Default `probe-low`.
  - `probe-low` is the HAT (ADR 0002): 3.3V → 1kΩ → node → **Probe** → ground,
    so `R = 1000·c / (1023 − c)` for an ADC count `c`. Every **Port** has a
    correction of 0.
  - `probe-high` is the hand-wired **Device**: 3.3V → **Probe** → node → 1kΩ →
    ground, so `R = 1000·(1023 − c) / c`, the conversion the controller always
    used. It also applies that **Device**'s hand-tuned per-**Port** corrections
    (Smoker −6, Food 1 −8, Food 2 +2, Food 3 −1, Food 4 −5 °F).

  An unknown value stops startup with a message naming the valid values. The
  startup log line states the divider in use (`journalctl -u meatgeek-controller
| grep divider`). Onboarding runs the controller with no flags; the hand-wired
  **Device** sets `probe-high` with a systemd drop-in, see the
  [device runbook](../../docs/devices/runbook.md#the-hand-wired-device-divider-probe-high).
  The conversion and corrections live in `internal/rtd` (`Divider`).

Telemetry is configured from the environment (`OTEL_EXPORTER_OTLP_ENDPOINT`),
not from flags.

## Displays

Every 5 s window the controller shows the five Ports on whichever displays
answered at start (`internal/display`). With none it runs exactly the same:
a missing display is one `display not found` line at start, never an error.
A display plugged in after start is not looked for: restart the controller
(`sudo systemctl restart meatgeek-controller`) to drive it. A display that
stops answering mid-run is one `display stopped answering` line (and one
`display answering again` if it comes back), never one per frame,
and the probe loop carries on. A display is redrawn at most once a second, and
only when its text changed.

Both use the probe text rules of `internal/rtd`: a Port with no reading shows
`unplg` on the Smoker line and `---` in a Food cell.

### Temperature unit

The displays show temperatures in the Device's unit (`temperatureUnit`, a cloud
setting), never an assumed °F (#1009). Readings are still measured, logged and
served by get_status in Fahrenheit. The controller is told the unit by
`set_temperature_unit` (the contract's `fahrenheit` or `celsius`; any other
value answers `{"result":"{\"error\":…}"}`, still `200`, and changes nothing) and saves it in
`$STATE_DIRECTORY/temperature-unit` (`/var/lib/meatgeek-controller`, from the
unit file's `StateDirectory=`). Until it is told this run, it shows:

| Known                         | OLED status line | LCD Smoker row      |
| ----------------------------- | ---------------- | ------------------- |
| told this run                 | (none)           | `Smoker 107 C`      |
| saved from an earlier run     | `C last known`   | `Smoker 107 C last` |
| never told (or no saved file) | `F default`      | `Smoker 225 F dflt` |

With no Smoker reading both displays still name the unit the Food Ports are in:
the LCD row says `Smoker unplg C` when told, `Smoker unplg C last` or
`Smoker unplg F dflt` when not, and a told unit's OLED status line is just
the letter, `C`.
The data-pusher tells it: it reads the twin's desired `temperatureUnit` (which
the API writes on a claim and on every change of the Device) on each connect
and patch, and POSTs it here, retrying until the controller answers, then
again every minute so a restarted controller is told. The controller logs
`set_temperature_unit: the displays show the Device's unit` only when what the
displays show changes, not for a unit told again; see
[the data-pusher's temperature unit](../data-pusher/README.md#temperature-unit).

### The OLED on J8

A 2.42" 128 × 64 OLED with an SSD1309 controller, I2C version (4 pins). The
SSD1309 takes the SSD1306 command set at 128 × 64, so the controller drives it
with Gobot's SSD1306 I2C driver at `0x3C`, or `0x3D` if nothing answers there
(the address jumper on some boards). The frame:

```text
S 225 F          the Smoker, 3× (21 px tall)
F default        the unit's status line, 1× (7 px): blank when told this run, or just the letter when the Smoker is unplugged
1 161      2 99  Food 1 and 2, 2× (14 px tall)
3 -40     4 ---  Food 3 and 4
```

`internal/display/testdata/*.txt` are the golden frames, one character per
pixel; `go test ./internal/display -update` rewrites them after a deliberate
layout change.

Wiring, with the Pi off. Match each wire **by name**, not by position: J8's
silkscreen reads **GND VCC SDA SCL** (pins 1 to 4), and these modules often
print **GND VCC SCL SDA**, so a straight 4-pin cable swaps SDA and SCL.

| J8 pin | J8 label | OLED pin |
| ------ | -------- | -------- |
| 1      | GND      | GND      |
| 2      | VCC      | VCC      |
| 3      | SDA      | SDA      |
| 4      | SCL      | SCL      |

J8's VCC comes only from jumper JP1: put the cap on the **3V3** end (pins 2–3).
With no cap the display gets no power. `i2cdetect -y 1` on the Pi then shows
`3c` (or `3d`); the controller's start logs `display found` with
`"display":"oled 0x3C"`.

### The LCD

The 20 × 4 LCD behind a PCF8574 backpack at `0x27` shows Food 1 and 2, Food 3
and 4, the Smoker, and the date and time to the minute. It can share the bus
with the OLED.

## Integration with MeatGeek V2

This device controller is designed to work with the new V2 system through:

1. **Data Pusher Service**: The separate `data-pusher` service polls this controller's API and sends data to Azure IoT Hub
2. **Existing API Compatibility**: Maintains the original API endpoints for backward compatibility
3. **Observability**: `internal/telemetry` sets up OpenTelemetry traces and metrics, exported over OTLP/HTTP to `OTEL_EXPORTER_OTLP_ENDPOINT` (the collector on the Pi); unset, nothing is exported. `internal/redmetrics` records RED metrics for each HTTP request and each probe read per Port, listed in [observability](../../docs/monitoring/observability.md#device-controller-red-metrics).

## Temperature Data Structure

get_status's `result` string, decoded (from the golden file). A probe with no
reading is `null`; `0` is a real 0 °F reading.

### When a probe has a reading

Every 10 ms the loop samples each probe's resistance, converted from the ADC
count for the configured `--divider` (a count of 0 or 1023, a rail rather than
a probe, records `0`); every 5 s `internal/rtd.Evaluate` turns the probe's window of
samples into a temperature. The window gives a temperature only when **every**
sample is non-zero and within the resistance range of a Pt1000 between
−40 °F and 800 °F (about 842.7 Ω to 2,562.4 Ω, computed from the same
Callendar–Van Dusen coefficients the conversion uses). The average is then
converted and the probe's correction added (`probe-high` only); a corrected value outside
−40…800 °F is also no reading.

Otherwise the probe has **no reading** for that window: NaN internally, `null`
in get_status, `---` in a Food Port's LCD cell and `unplg` on the Smoker row. The previous value is never kept, so a probe
unplugged mid-cook stops reporting at the next window. This is what keeps a
floating (unplugged) input, which samples as a mix of zeros and tens of kΩ,
from showing as thousands of degrees (HAR-151). Before the first window every
probe is `null`.

```json
{
  "id": "",
  "ttl": 259200,
  "smokerid": "meatgeek3",
  "type": "",
  "temps": {
    "smokerTemp": 64.4,
    "food1Temp": 66.2,
    "food2Temp": 65.9,
    "food3Temp": 0,
    "food4Temp": null
  },
  "currentTime": "2026-11-23T15:04:05Z"
}
```

get_temps's `result` is the `temps` object alone.

## Build Information

Run `make info` to see current build configuration:

- Binary name and version
- Build timestamp
- Go version and target platform

## Troubleshooting

### Common Issues

1. **Permission Errors on Pi**: The service runs as `meatgeek`, which needs group `meatgeek` on the SPI and I2C nodes; see the [device runbook](../../docs/devices/runbook.md)
2. **Port Already in Use**: Check if another instance is running
3. **Sensor Read Errors**: Verify hardware connections, and that `--divider` matches the board (every probe reading wildly wrong usually means the wrong side)

### Debugging

```bash
# On the Pi: service status and live logs
systemctl status meatgeek-controller
journalctl -u meatgeek-controller -f
```

## Contributing

This project follows the MeatGeek V2 monorepo development practices:

- Use `nx format device-controller` for consistent code formatting
- Run `nx lint device-controller` before committing
- Test changes with `nx test device-controller`
