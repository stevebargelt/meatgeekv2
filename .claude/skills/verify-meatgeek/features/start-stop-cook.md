# Start and stop a Cook

A User starts a Cook on one of their Devices (with a name, Smoker target and optional Cuts
and Milestones), watches it live, and stops it.

## Sub-features

- `start-from-device` **Start cook** in a Device's row opens `form "Start a cook on <Device name>"`.
- `start-from-cooks` **Start a cook** on the Cooks page opens `form "Start a cook"` with a `combobox "Device"`.
- `start-cuts` **Add cut** / **Add milestone** add `group "Cut N"` / `group "Milestone N"` with Name, Kind of meat, Weight (lb) (optional), Food Port, Temperature, Action, Smoker target (optional) (cuts-milestones.md). Temperature labels follow the Device's unit: `(°F)` or `(°C)`.
- `live-panel` the Cook page's `region "Live readings"` (`cook-live-panel`) shows the latest Readings (`[data-channel="smoker"] dd`, food1–food4) and a `live-badge`. `data-state` (#297): `connecting`, `reconnecting`, `signed-out`, or the Device's state, as on the Devices list: `live` (badge `Live · last Reading 3 s ago`), `online`, `offline` or `unknown` (`Status unknown · …`). While connected with no Reading yet the panel also shows `Waiting for the first reading…`.
- `alarms` open Alarms on an Active Cook (alarms.md).
- `stop` **Stop cook** → `group "Confirm stop"` → **Yes, stop cook**; status becomes `completed`.
- `one-active` a Device with an Active Cook cannot start another: its row shows `link "Cooking: <name>"` instead of **Start cook**; a 409 shows `This device already has an active cook.` with `link "Open the active cook"`; the Cooks page says `Every Device has an Active Cook` when all have one.

## How to get to it (user POV)

- Devices page: `button "Start cook"` in the Device's row.
- Cooks page: `button "Start a cook"`.
- A running Cook: its row on the Cooks page (status `active`), or the redirect after starting.

## Driving it with web.mjs

Preconditions:

- `verify.sh doctor` passes.
- The Verification Device `meatgeek-dev-verify` is claimed by this User and has no Active Cook. Otherwise report `precondition unmet: …`. Never use `meatgeek-proto-1`.
- For live Readings: simdevice env exported (features/README.md).

- **Start from the Device.** In the `Verify smoker` row choose `button "Start cook"`; in `form "Start a cook on Verify smoker"` fill `Name` (exact) with a run-unique name (`verify <run id>`) and `Smoker target (°F)` (the label ends `(optional)`; the journey matches by prefix) with `225`; choose `button "Start"` (exact). URL becomes `/cooks/<uuid>`; `heading "<name>"`; the `Smoker target` definition reads `225 °F`.
- **Twin received it.** `simdevice --twin --count 0` prints a twin whose desired cook id is the new `<uuid>`.
- **Live.** Run `simdevice --twin --count 10 --interval 2s --smoker 231` in the background; `getByTestId('cook-live-panel')` reaches `data-state="live"` and `[data-channel="smoker"] dd` reads `231` °F (231.0 °F or the unit the Device is set to).
- **Stop.** `button "Stop cook"` → in `group "Confirm stop"` choose `button "Yes, stop cook"`. The `Status` definition reads `completed`; `cook-live-panel` is gone; no `button "Stop cook"`.
- **Read-back.** `api('GET', '/cooks/<uuid>')` has `status: "completed"` and an `endTime`.
- **Proof.** Shots of the filled form, the started Cook, the live panel with the Reading, and the stopped Cook; the read-backs in `steps.log`.
- **Cleanup.** If the journey fails between start and stop, stop the Cook with `verify.sh api POST /cooks/<uuid>/stop` and say so in `steps.log`.

- **Proven by** `journeys/start-stop-cook.mjs` (start from the Device row, twin names the
  Cook, live Reading 231 °F, stop, read-back). It spawns simdevice itself and stops the
  Cook through the API if anything fails between start and stop.
- **Fails when** the live panel stops showing Readings (`live-panel.tsx` renders no value): `231` never appears. Shown on dev 2026-12-04 by a local break, then PASS once reverted
  (`dist/.verify/20261204T173613Z-9686`).

## Gotchas

- Starting a Cook on a real Device changes its twin and can notify the owner's phone. Only the Verification Device.
- `GET /temperatures/current/<device>` answers 404 until the Device's first Reading: expected,
  not a failure.
- The live panel takes the Device's newest Reading, from before this Cook too: with none it shows `Waiting for the first reading…`; with an old one it is not `live` and its badge reads `Online`, `Offline` or `Status unknown` with that Reading's age. It filters by Device, not Cook; `--twin` still matters for the chart, Milestones and Alarms, which count only Readings stamped with the Cook.
- A Reading belongs to a Cook by the cook id the Device stamps (issue #428); for a few seconds after start the Device may not have it yet.
- Cook names are not unique; assert on the URL's id.
