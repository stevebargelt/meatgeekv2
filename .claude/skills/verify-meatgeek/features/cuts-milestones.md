# Cuts and Milestones

A Cook holds Cuts, each on a Food Port and each with Milestones (a temperature and an
Action, optionally a new Smoker target). When the Cut's probe reads at or above a
Milestone's temperature on two Readings in a row, the Milestone is **Reached**; the Owner
**acknowledges** it. While the Cook is Active the Owner can change its Cuts.

## Sub-features

- `cuts-on-start` the start form's **Add cut** / **Add milestone** (start-stop-cook.md, `start-cuts`).
- `cuts-read` the Cook page's `region "Cuts"`: one `listitem "Food N: <cut name>"` per Cut, its Milestones as `li.milestone` with `data-state` `pending`, `reached` or `acknowledged` and the text `Pending`, `Reached <time>` or `Acknowledged <time>`.
- `milestone-reached` the API reaches the Milestone from the Device's Readings (`apps/api/src/functions/cooks/active-cook/milestone-rule.ts`).
- `milestone-acknowledge` `button "Acknowledge <Action>"` on a reached Milestone of an Active Cook (`POST /cooks/{id}/milestones/{milestoneId}/acknowledge`).
- `edit-targets` `button "Edit targets"` (on the Cook page, above **Stop cook**; #1069 replaced the Cuts section's Change cuts) opens `form "Edit targets"`: `Smoker target (°F)`, `Smoker range (± °F)` (the Device's unit) and the start form's Cuts editor (with **Remove cut N** / **Remove milestone N**), with **Save targets** and **Cancel**. Save sends `PUT /cooks/{id}/targets` (after `GET /cooks/{id}`) when the target or a Cut changed, `PUT /cooks/{id}/smoker-range` when the range changed, and nothing when nothing changed; a blank Smoker target clears it. Only while the Cook is Active; a Cook with no Cuts reads `No cuts.` and still offers it, so Cuts can be added mid-Cook. A refused save shows the API's message next to the field; 409 `COOK_NOT_ACTIVE` closes the form, says `This cook has ended, so it can no longer be changed.` and reads the Cook again.
- `smoker-target` the Cook's Smoker target. The web changes it, and the Smoker range, with Edit targets; a target left as the form opened resends the current one. iOS changes both with its own **Edit targets** (`PUT /cooks/{id}/targets`, `PUT /cooks/{id}/smoker-range`; see iOS below). Acknowledging a Milestone that carries a Smoker target also sets it.

## How to get to it (user POV)

- Start a Cook with a Cut (Devices row **Start cook**, or the Cooks page), then its Cook page.
- An Active Cook's row on the Cooks page.

## Driving it with web.mjs

Preconditions:

- `verify.sh doctor` passes; the Verification Device (`scripts/device.sh`) is claimed by this User with no Active Cook.

- **Start with a Cut.** In `form "Start a cook on <Device name>"`: **Add cut**; in `group "Cut 1"` fill `Name`, `Kind of meat`; `Food Port` defaults to the first free port (`1`). **Add milestone**; in `group "Milestone 1"` fill `Temperature (°F)` and `Action`.
- **Reach it.** simdevice's Food 1 starts at 150 °F and climbs (`SyntheticStatus`), so a Milestone at 140 °F on Food 1 is reached by its second Reading: `simdevice --twin --count 20 --interval 2s --smoker 226`.
- **Acknowledge.** `button "Acknowledge <Action>"`; the item reads `Acknowledged …`; `api('GET', '/cooks/<id>')` has `cuts[0].milestones[0].state === 'acknowledged'` with `acknowledgedAt`.
- **Edit targets.** `button "Edit targets"`; in `form "Edit targets"` fill `Smoker target (°F)` and `Smoker range (± °F)`, and in `group "Cut 1"` change `Name`; **Save targets**; the page's `Smoker target` and `Smoker range` and the Cuts region show the new values, and the read-back agrees.
- **Proven by** `journeys/cuts-milestones.mjs`: PASS on dev 2026-12-04 (API `f806247e`) and 2026-12-07 (`dist/.verify/20261207T014805Z-17005`). The open page shows Reached with no reload, through the hub's `cook_changed` (#734): about 5 s after the start on 2026-12-04, 19 s on 2026-12-07; then acknowledge, change cuts and stop, each read back. Since #1069 the journey edits the Smoker target, Smoker range and Cut name in one Edit targets save. PASS on dev 2026-12-18 with Edit targets (#1070, this checkout's build of 2736c2cd on :4200: `PUT /targets` 200, `PUT /smoker-range` 200, page and read-back 240 °F, ± 18 °F). A Vercel preview cannot drive it: the dev API's CORS allows no preview origin (`dev.tfvars`).
- **Fails when** the page ignores `cook_changed` (`cook-detail-page.tsx`; the #734 bug): Reached never shows without a reload. Shown on dev 2026-12-04 by a local break, then PASS once reverted
  (`dist/.verify/20261204T173613Z-9686`).
- **iOS: proven by** `ios.sh drive cuts-milestones` (#737): the open Cook screen shows a Smoker Target the runner set through the API before any Reading (225 → 240 °F, #760; swiping up to the details row when a Device Silent card above it has pushed it off-screen), then the Milestone Pending, then Reached from the Readings, then Acknowledged after an acknowledge through the API sent once the last Reading has landed, so only `cook_changed` can show it. Never pull-to-refresh; the test swipes only up. The runner stops its Cook on every exit, Ctrl-C included.
  - **Passed** on dev on 2026-12-06 (run `20261206T002350Z-90918`, a0957b3b deployed): all 6 steps. The Smoker Target showed in 1.2 s and the acknowledge in 68.9 s.
  - **Passed** again on 2026-12-07 (run `20261207T014805Z-17005`, 9e716c32 deployed): all 6 steps; the Smoker Target showed in 2.5 s and the acknowledge in 67.7 s. Two earlier attempts that day failed: one launched signed out at step 1 (not seen again), and one never reached step 1 because `POST /cooks` got 503 `DEVICE_TWIN_UPDATE_FAILED` while IoT Hub hung.
  - **Fails when** the screen ignores `cook_changed` (its `onCookChanged:` handler removed from `CookDetailModel`), in the same run:
    - with every step in place, it stops at step 3, which still shows "Smoker target, 225 °F";
    - with step 3 left out, it stops at step 6 after 240 s, which still shows "Reached".
  - **Ctrl-C** after "started Cook": `ios.sh` exits 130, the runner stops the Cook (HTTP 200) and releases the lock, and no Active Cook is left on `meatgeek-dev-verify`.

- **Proven by** `journeys/start-with-cut-read-only.mjs`: PASS on dev on 2026-12-05 (owner checks 623.1, 624.4), and on
  2026-12-07 against https://meatgeekv2-web.vercel.app serving 9e716c32.
  - It starts from **Cooks** → **Start a cook** (`form "Start a cook"`, `Device` picked by id), with Cut
    Brisket, beef, 12 lb, Food 1. The Cut has two Milestones: 152 °F Spritz, and 165 °F Wrap with smoker
    target 275.
  - The Cook page lists `Food 1 · Brisket`, `beef · 12 lb` and `165 °F · Wrap · smoker to 275 °F`.
  - 10 Readings reach Spritz. The Cook is then stopped with Spritz unacknowledged, and the page shows neither
    Edit targets nor Acknowledge, before or after a reload.

## Gotchas

- An open Cook page learns of a reached or acknowledged Milestone from the hub's `cook_changed` (#734) and reads the Cook again. Since #760 every Active Cook write the Owner can see announces it: Cuts saved, Smoker target or range set, Alarms raised, acknowledged or cleared. iOS follows it too (#737). If Reached never shows but `GET /cooks/<id>` says `reached`, check that the deployed `recordTargetsReached` has a `signalR` output binding (`az functionapp function list`): a dev apply blocked by the destroy guard leaves the old API in place. Never add a reload to the journey; the User does not reload.
- Reached needs **two** Readings in a row at or above the temperature; one spike never counts. A Reading with no value for the Cut's Food Port is skipped and does not break the run. Readings count by the Cook's time window on its Device, not the cook id they carry (#586).
- Since #756 a Device quiet for 2 minutes raises Device Silent on the Active Cook (alarms.md). A 20 × 2 s run can end before acknowledge, Edit targets and stop are done; send for longer (`--count 90`) when driving by hand.
- When the Device's unit is unknown (`GET /devices` failed, or the Device is no longer the User's), `Temperatures are not shown: …` replaces `region "Cuts"`.
- A completed or cancelled Cook shows its Milestones but no Acknowledge or Edit targets.
- Acknowledging a Milestone that has a Smoker target sets the Cook's Smoker target to it: the new target joins the Smoker Target history, Smoker Ready is pending again and open Alarms clear. Acknowledging a pending or already-acknowledged Milestone answers 200 and changes nothing; 404 `Milestone not found`; 409 `A Milestone can be acknowledged only on a running cook`.
- In Edit targets, changing a Milestone's temperature or its Cut's Food Port puts it back to Pending; changing only its action or Smoker target keeps its state. Save targets reads the Cook again first, so a Smoker target changed elsewhere is kept unless the form's was changed.

## iOS

A Cook screen lists Cuts (only when there are some) under `Cuts`: `cookDetail.cut.<port>` reads `Food Port N: <name> · <meat> · <weight> lb`, each Milestone's state `cookDetail.milestone.<id>.state` reads `Pending`, `Reached` or `Acknowledged` (no time), and a reached one has the plain `Acknowledge` button `cookDetail.acknowledge.<id>`. Milestones are not sorted (the web sorts them by temperature). The start form's temperatures are always °F; Edit targets' Smoker target and range are in the Device's unit (#1071).

While the Cook is Active:

- **Edit targets** (`cookDetail.editTargets`, the only edit button since #1068; Change smoker is gone): the Smoker target `editTargets.target.grill` (the Device's unit, since c45c00cd), the Smoker range `editTargets.range` (± the Device's unit) and the Cuts editor, saved with `editTargets.save`. Save sends only what changed: the target and Cuts as `PUT /targets` (the target the sheet opened with, without reading the Cook again, unlike the web's Save targets; an empty field clears it), then a changed range as `PUT /smoker-range`. Nothing changed sends nothing. An open web page shows the new target without a reload (`cook_changed`).
