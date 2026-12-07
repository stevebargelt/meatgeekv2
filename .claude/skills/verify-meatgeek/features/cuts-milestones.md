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
- `change-cuts` `button "Change cuts"` opens `form "Change cuts"` (the start form's Cuts editor) with **Save cuts** (`PUT /cooks/{id}/targets`). Only while the Cook is Active.

## How to get to it (user POV)

- Start a Cook with a Cut (Devices row **Start cook**, or the Cooks page), then its Cook page.
- An Active Cook's row on the Cooks page.

## Driving it with web.mjs

Preconditions:

- `verify.sh doctor` passes; the Verification Device (`scripts/device.sh`) is claimed by this User with no Active Cook.

- **Start with a Cut.** In `form "Start a cook on <Device name>"`: **Add cut**; in `group "Cut 1"` fill `Name`, `Kind of meat`; `Food Port` defaults to the first free port (`1`). **Add milestone**; in `group "Milestone 1"` fill `Temperature (°F)` and `Action`.
- **Reach it.** simdevice's Food 1 starts at 150 °F and climbs (`SyntheticStatus`), so a Milestone at 140 °F on Food 1 is reached by its second Reading: `simdevice --twin --count 20 --interval 2s --smoker 226`.
- **Acknowledge.** `button "Acknowledge <Action>"`; the item reads `Acknowledged …`; `api('GET', '/cooks/<id>')` has `cuts[0].milestones[0].state === 'acknowledged'` with `acknowledgedAt`.
- **Change cuts.** `button "Change cuts"`; in `form "Change cuts"` → `group "Cut 1"` change `Name`; **Save cuts**; the region shows the new name and the read-back agrees.
- **Proven by** `journeys/cuts-milestones.mjs`: PASS on dev 2026-12-04 (API `f806247e`). The open page shows Reached with no reload, about 5 s after the start, through the hub's `cook_changed` (#734); then acknowledge, change cuts and stop, each read back.
- **Fails when** the page ignores `cook_changed` (`cook-detail-page.tsx`; the #734 bug): Reached never shows without a reload. Shown on dev 2026-12-04 by a local break, then PASS once reverted
  (`dist/.verify/20261204T173613Z-9686`).
- **iOS: proven by** `ios.sh drive cuts-milestones` (#737): the open Cook screen shows a Smoker Target the runner set through the API before any Reading (225 → 240 °F, #760), then the Milestone Pending, then Reached from the Readings, then Acknowledged after an acknowledge through the API sent once the last Reading has landed, so only `cook_changed` can show it. Never pull-to-refresh; the test swipes only up. The runner stops its Cook on every exit, Ctrl-C included.
  - **Passed** on dev on 2026-12-06 (run `20261206T002350Z-90918`, a0957b3b deployed): all 6 steps. The Smoker Target showed in 1.2 s and the acknowledge in 68.9 s.
  - **Fails when** the screen ignores `cook_changed` (its `onCookChanged:` handler removed from `CookDetailModel`), in the same run:
    - with every step in place, it stops at step 3, which still shows "Smoker target, 225 °F";
    - with step 3 left out, it stops at step 6 after 240 s, which still shows "Reached".
  - **Ctrl-C** after "started Cook": `ios.sh` exits 130, the runner stops the Cook (HTTP 200) and releases the lock, and no Active Cook is left on `meatgeek-dev-verify`.

- **Proven by** `journeys/start-with-cut-read-only.mjs`: PASS on dev on 2026-12-05 (owner checks 623.1, 624.4).
  - It starts from **Cooks** → **Start a cook** (`form "Start a cook"`, `Device` picked by id), with Cut
    Brisket, beef, 12 lb, Food 1. The Cut has two Milestones: 152 °F Spritz, and 165 °F Wrap with smoker
    target 275.
  - The Cook page lists `Food 1 · Brisket`, `beef · 12 lb` and `165 °F · Wrap · smoker to 275 °F`.
  - 10 Readings reach Spritz. The Cook is then stopped with Spritz unacknowledged, and the page shows neither
    Change cuts nor Acknowledge, before or after a reload.

## Gotchas

- An open Cook page learns of a reached or acknowledged Milestone from the hub's `cook_changed` (#734) and reads the Cook again. If Reached never shows but `GET /cooks/<id>` says `reached`, check that the deployed `recordTargetsReached` has a `signalR` output binding (`az functionapp function list`): a dev apply blocked by the destroy guard leaves the old API in place. Never add a reload to the journey; the User does not reload.
- Reached needs **two** Readings in a row at or above the temperature; one spike never counts.
- A completed or cancelled Cook shows its Milestones but no Acknowledge or Change cuts.
- Acknowledging a Milestone that has a Smoker target sets the Cook's Smoker target to it.
- In Change cuts, changing a Milestone's temperature or its Cut's Food Port puts it back to Pending; changing only its action or Smoker target keeps its state. Save cuts reads the Cook again first, so a Smoker target changed elsewhere is kept.
