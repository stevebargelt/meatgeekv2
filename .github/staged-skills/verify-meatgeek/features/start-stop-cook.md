# Start and stop a Cook

A User starts a Cook on one of their Devices (with a name, Smoker target and optional Cuts
and Milestones), watches it live, and stops it.

## Sub-features

- `start-from-device` **Start cook** in a Device's row opens `form "Start a cook on <Device name>"`.
- `start-from-cooks` **Start a cook** on the Cooks page opens `form "Start a cook"` with a `combobox "Device"` listing only Devices with no Active Cook (an Offline one as `<name> (Offline)`; preselected when it is the only one). Until a Device is chosen, Smoker target and Cuts are hidden behind `Choose a Device to set temperatures.`. While the Devices load, the button is disabled. When no Device can start, a note says `Claim a Device to start a Cook`, `Every Device has an Active Cook` or `Could not read your Devices`. The page has a second `combobox "Device"` in `form "Filter cooks"`: scope lookups to the start form.
- `start-cuts` **Add cut** / **Add milestone** add `group "Cut N"` / `group "Milestone N"` with Name, Kind of meat, Weight (lb) (optional), Food Port, Temperature, Action, Smoker target (optional) (cuts-milestones.md). Temperature labels follow the Device's unit: `(°F)` or `(°C)`.
- `live-panel` the Cook page's `region "Live readings"` (`cook-live-panel`) shows the latest Readings (`[data-channel="smoker"] dd`, food1–food4) and a `live-badge`. `data-state` (#297): `connecting` (badge `Connecting…`), `reconnecting` (`Reconnecting…`), `signed-out` (`Sign in again`, with `Your sign-in has expired. Sign out and sign in again.`), or the Device's state, as on the Devices list: `live` (badge `Live · last Reading 3 s ago`), `online`, `offline` or `unknown` (`Status unknown · …`). While not `live` it reads the Device again every 30 s. While connected with no Reading yet the panel also shows `Waiting for the first reading…`. `live-reading-time` reads `Reading at … (N ago)` or `No reading yet`. When the Cook's Device cannot be read, the panel says `Readings are not shown: this cook's Device could not be read.`
- `alarms` open Alarms on an Active Cook (alarms.md).
- `stop` **Stop cook** → `group "Confirm stop"` (`Stop <name>? The cook is marked completed and the device is told to stop.`, with Cancel) → **Yes, stop cook** (`Stopping…`); status becomes `completed`.
- `twin-retry` a 503 means the Cook was saved or stopped but its Device was not told. Start: alert `The cook was saved, but the device was not told about it. Retry to tell the device.` with `link "Open the cook"` and `button "Retry"`. Stop: `The cook was stopped, but the device was not told. Retry to tell the device.` with **Retry**. Every request gives up after 20 s with `The MeatGeek API did not answer within 20 seconds. Try again.` (`apps/web/src/api/request-policy.ts`, #919, #1043). GET, PUT, DELETE and `POST /devices/claim` are sent once more first; the Start and Stop POSTs and a rename's PATCH are never resent. Seen on dev 2026-12-27 with a rename whose PATCH `page.route` never answered: the alert after 20 s, the PATCH sent once (`dist/.verify/20261227T091946Z-19045`). After a Stop's 503 the Cook reads `completed`, but the Device's twin still names it (`activeCookId`), so the Device's next Readings carry a stopped Cook, until a retried stop answers 200. Seen on dev 2026-12-07 at 02:46 UTC; the retry at 02:48 cleared it. Journeys stop through `scripts/cook.mjs`, which retries.
- `one-active` a Device with an Active Cook cannot start another: its row shows `link "Cooking: <name>"` instead of **Start cook**; a 409 shows `This device already has an active cook.` with `link "Open the active cook"` (reachable only from a form opened before another client started a Cook); the Cooks page says `Every Device has an Active Cook` when all have one. Both pages read the Active Cooks through one `GET /cooks?status=active&limit=100` (`useActiveCooks`, #1051): when it answers `hasMore: true` (over 100 Devices cooking) the list is incomplete, every row offers **Start cook**, no row shows `Cooking:`, and the Devices page shows `status` `You have more active cooks than MeatGeek reads at once, so any device may be busy. Starting a cook on a busy device says so.`; Start Cook offers every Device. Dev cannot reach 100 Active Cooks, so that branch is proven by `start-cook.spec.tsx` and `start-cook-entry.spec.tsx` only.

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
- **Live.** Run `simdevice --twin --count 10 --interval 2s --smoker 231` in the background; `getByTestId('cook-live-panel')` reaches `data-state="live"` and `[data-channel="smoker"] dd` reads `231 °F` (one decimal at most, never `.0`). On a °C Device it reads `110.6 °C`; the journey assumes °F (it fills `Smoker target (°F)`).
- **Stop.** `button "Stop cook"` → in `group "Confirm stop"` choose `button "Yes, stop cook"`. The `Status` definition reads `completed`; `cook-live-panel` is gone; no `button "Stop cook"`.
- **Read-back.** `api('GET', '/cooks/<uuid>')` has `status: "completed"` and an `endTime`.
- **Proof.** Shots of the filled form, the started Cook, the live panel with the Reading, and the stopped Cook; the read-backs in `steps.log`.
- **Cleanup.** If the journey fails between start and stop, stop the Cook with `verify.sh api POST /cooks/<uuid>/stop` and say so in `steps.log`.

- **Proven by** `journeys/start-stop-cook.mjs` (start from the Device row, twin names the
  Cook, live Reading 231 °F, stop, read-back). It spawns simdevice itself and stops the
  Cook through the API if anything fails between start and stop. PASS on dev 2026-12-07 at
  154def76 and again at 9e716c32 (#758), where the live panel read `Live · last Reading 0 s ago`
  and `Reading at 12/6/2026, 7:27:42 PM (0 s ago)` (`dist/.verify/20261207T014805Z-17005`).
- **The two pages agree proven by** `journeys/active-cooks-agree.mjs` (#1051): starts a Cook on
  the Verification Device through the API, then the Devices page row shows `Cooking: <name>` with no
  **Start cook** and no may-be-busy note, and the Cooks page's Start a cook does not offer that Device
  (`Every Device has an Active Cook` when it is the only one); stops the Cook whatever happens.
  PASS on dev 2026-12-17 (pipeline agent run).
- **Leaving Live proven by** `journeys/live-panel-leaves-live.mjs` (#956): the same start, 5
  Readings 2 s apart, `data-state="live"`, then once simdevice stops, `online` or `offline` with
  the badge `<Online|Offline> · last Reading <age> ago` within the Live window plus 60 s, then
  stop. PASS on dev 2026-12-15 at 38fddce0 (pipeline agent run): `Live · last Reading 0 s ago`,
  then `Offline · last Reading 1 min 30 s ago` at the default 30 s interval.
- **Fails when** the live panel stops showing Readings (`live-panel.tsx` renders no value): `231` never appears. Shown on dev 2026-12-04 by a local break, then PASS once reverted
  (`dist/.verify/20261204T173613Z-9686`).

## Gotchas

- Starting a Cook on a real Device changes its twin and can notify the owner's phone. Only the Verification Device.
- `GET /temperatures/current/<device>` answers 404 until the Device's first Reading: expected,
  not a failure.
- The live panel takes the Device's newest Reading, from before this Cook too: with none it shows `Waiting for the first reading…`; with an old one it is not `live` and its badge reads `Online`, `Offline` or `Status unknown` with that Reading's age. It filters by Device, not Cook.
- A Reading belongs to the Cook that was Active on its Device when it was taken: its time window, not the cook id the Device stamps from its twin (#586 for the Milestone, Smoker and Alarm rules; #588 for `GET /temperatures/history?deviceId=<device>&cookId=<id>`, which needs `deviceId`: `GET /temperatures?cookId=` answers 404, seen on dev 2026-12-27). The stamp is missing for a few seconds after a start; it changes nothing. `--twin` is still how simdevice learns of the Cook for `simdevice --twin --count 0`'s check.
- When IoT Hub hangs, Start and Stop take about 10 s (the API's twin call times out) and may end in the 503 above. Before #808 the Devices page took as long; since #808 it waits at most 3 s for twin reads, and a Device it could not read shows `Status unknown` unless it is Live. On dev 2026-12-07 from 01:40 UTC the hub hung twin reads and Device connects for minutes at a time, for some Devices and not others; a twin read by `az iot hub device-twin show` shows whether it is hanging now.
- Cook names are not unique; assert on the URL's id.

## iOS

`ios.sh drive start-stop` taps the Device's row, then the Device screen's **Start cook** (`deviceDetail.startCook`). PASS on dev 2026-12-07 at 154def76 and again at 9e716c32 (#758; `dist/.verify/20261207T014805Z-17005`): a pushed Reading reached the open screen in 14.6 s, then 10.2 s, and the test waits for `live.badge` to read `Live · last Reading `. Before anything changes it has the Device sync its twin; if IoT Hub refuses the Device it stops with `precondition unmet: simdevice could not sync …` and the reason. The row's leading swipe (`device.startCook.<id>`) and context menu do the same. The Cooks tab's toolbar **Start a cook** (`cooks.startCook`) opens the sheet with a Device picker (`startCook.device`: `Choose…`, `<name> · Offline`); notes go to `cooks.startNote`. The sheet `Start a cook` (header `On <device>` when opened for one Device) has `startCook.name`, the Smoker target and Cuts, and `startCook.submit` (`Starting…`).

- Temperatures on iOS forms are always °F (`Smoker target (°F, optional)`, `Temperature (°F)`), whatever the Device's unit.
- Outcomes show in `startCook.problem`: 409 `This device already has an active cook.` with `startCook.openActive`; 503 the saved-but-not-told message with Retry and `startCook.openSaved`.
- Each Start or Stop attempt is given up after 10 s and sent once more with the same id (#480, #657, #795). If neither answers: `Starting the cook got no answer. It may have started: tap Start again to check, which cannot start it twice.` (or `Stopping the cook got no answer. It may have stopped: tap Stop cook again to check, which is safe either way.`), followed by `Attempt 1: …. Attempt 2: ….`, naming the step each attempt waited in.
- Live: `live.badge` (value `connecting`, `reconnecting`, `signedOut`, `live`, `online`, `offline` or `unknown`; label as on the web, e.g. `Live · last Reading 1 min 30 s ago`), `live.readingTime`, `live.firstReading` (`Waiting for the first reading…`), `live.signedOut` (#297).
- Stop: `cookDetail.stop`, then the dialog `Stop <name>?` → `stop.confirm`; a 503 shows in `cookDetail.stopProblem`. Status reads `Completed`.
- A busy Device's row has a `Cooking: <name>` button, and its screen has `Open <name>`.
- The drive claims the Device if it is unclaimed and names it `iOS acceptance smoker`; it also stops a Cook an earlier run left on it. The web journey reads the Device's name from `GET /devices`, so it still works after an iOS run.
