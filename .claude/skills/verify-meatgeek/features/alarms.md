# Alarms

While a Cook is active, its page shows each open Alarm above the Cook's fields, and the User
acknowledges it there. An Alarm clears by itself when its cause ends; cleared Alarms are not
shown. A finished Cook shows no Alarms, even when its stored Cook has some.

## Sub-features

- `device-silent` `Device Silent: not Live for 2 minutes, since <time>`: the Device sent no
  Reading for 3 reading intervals (not Live), and stayed that way for 2 minutes. The API's
  30 s timer `deviceSilentAlarms` raises it (#756). A Reading clears it.
- `smoker-out-of-range` `Smoker out of Range at <temp> (target <temp>), since …`: raised only
  after Smoker Ready (two Readings in a row inside target ± range), when the Smoker reads
  outside the range.
- `food-probe-lost` `Food Probe Lost for <Cut> on Food Port N, since …`: a Food Port with a Cut
  stops reading (#621).
- `acknowledge` `button "Acknowledge"` in the Alarm → `POST /cooks/{id}/alarms/{alarmId}/acknowledge`;
  the Alarm then reads `Acknowledged <time>` and stays until it clears.

## How to get to it (user POV)

- An Active Cook's page: the `Cooking: <name>` link in the Device's row, or the Cook's name on
  the Cooks page.

## Driving it with web.mjs

Preconditions:

- `verify.sh doctor` passes; `apps/data-pusher/dist/simdevice` is built.
- The Verification Device is claimed by this User with no Active Cook (features/README.md).
- The dev API has the Alarm's rule: Device Silent needs an App Deploy Dev run after #756 whose
  `Publish to the dev Function App` step succeeded. Without it the Alarm never comes: report
  `precondition unmet`, not a failure of the app.

- **Locate.** Each open Alarm is `getByRole('alert', { name: 'Alarm' })` with `data-kind`
  `deviceSilent`, `smokerOutOfRange` or `foodProbeLost`.
- **Device Silent.** Start a Cook from the Device row; `simdevice --twin --count 1 --interval 2s`
  once; poll `api('GET', '/cooks/<id>')` every 10 s (cap 7 min) for an `alarms[]` entry with
  `kind: "deviceSilent"`; reload the Cook page; the Alarm shows. **Acknowledge** → `Acknowledged …`;
  read back `acknowledgedAt`. Run simdevice once more; `clearedAt` appears within 90 s; after a
  reload the Alarm is gone. Stop the Cook.
- **Proof.** Shots of the Cook before silence, the Alarm shown, acknowledged and cleared; the
  read-backs (`raisedAt`, `acknowledgedAt`, `clearedAt`) in `steps.log`; `simdevice.log`.
- **Proven by** `journeys/device-silent-alarm.mjs` (about 5 minutes): PASS on dev 2026-12-04 at
  `0f7914fd`. Raised 3 min 33 s after the last Reading, acknowledged, cleared 16 s after the next one. It stops the Cook through
  the API if anything fails after the start.
- **Fails when** the Cook page hides open Alarms (`cook-detail-page.tsx`): the API raises it but the page never shows it. Shown on dev 2026-12-04 by a local break, then PASS once reverted
  (`dist/.verify/20261204T173613Z-9686`).

## Gotchas

- No push is sent when an Alarm is raised or cleared (`cook_changed` is for Milestones), so an
  open Cook page does not show a new Alarm until it reads the Cook again: reload it.
- Smoker out of Range and Food Probe Lost are not proven here yet. Smoker out of Range needs
  Smoker Ready first (send in-range Readings, then out-of-range ones).
- Alarms also push Notifications to the User's phone when it is registered; the Verification
  Device's Cooks belong to whoever runs the journey.
