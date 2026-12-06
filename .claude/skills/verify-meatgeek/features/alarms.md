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
- The dev API has the Alarm's rule and its announcements: a Deploy Dev App run after #785
  (8660428d) whose `Publish to the dev Function App` step succeeded. Device Silent needs #756;
  the Alarm showing without a reload needs #760; 0 Cook reads during ordinary Readings needs
  #785 (#784). Before #756 the Alarm never comes: report `precondition unmet`, not a failure of
  the app.

- **Locate.** Each open Alarm is `getByRole('alert', { name: 'Alarm' })` with `data-kind`
  `deviceSilent`, `smokerOutOfRange` or `foodProbeLost`.
- **Device Silent.** Start a Cook from the Device row and keep its page open, never reloading
  it (#760: every change the Owner sees is announced with `cook_changed`). Run `simdevice --twin
--count 60 --interval 2s` (2 minutes of Readings): the page makes no `GET /cooks/<id>`, since
  nothing it shows changed. Then silence: the Alarm shows by itself (cap 7 min). Acknowledge it
  through the API (`POST /cooks/<id>/alarms/<alarmId>/acknowledge`, as another phone would): the
  page shows `Acknowledged …`. Run simdevice once more: the Alarm leaves the page within 90 s.
  Any reload or main-frame navigation after the start fails the journey. Stop the Cook.
- **Proof.** Shots of the Cook before silence, the Alarm shown, acknowledged and cleared; per
  phase in `steps.log`, the page's own Cook reads (0 during ordinary Readings) and the read-backs
  (`raisedAt`, `clearedAt`); `simdevice.log`.
- **Proven by** `journeys/device-silent-alarm.mjs` (about 7 minutes): PASS on dev 2026-12-06 at
  a0957b3b (`dist/.verify/20261206T004152Z-8164`, owner checks 760.2 and 784.1). Phase 1 sent 60
  Readings and the page read the Cook 0 times. The Alarm showed 4 minutes after the last Reading
  with 1 read, on `cook_changed`. It showed Acknowledged after the API acknowledge, and cleared
  1.4 s after the next Reading. It stops the Cook through the API if anything fails after the
  start.
- **Fails when** a Reading announces `cook_changed` when nothing the Owner sees changed: phase 1
  failed on dev 2026-12-05 (owner check 760.2, #784), before #785. A Cook with no Cuts
  announced on its first Reading.
- **Fails when** the Cook page hides open Alarms (`cook-detail-page.tsx`): the API raises it but the page never shows it. Shown on dev 2026-12-04 by a local break, then PASS once reverted
  (`dist/.verify/20261204T173613Z-9686`).

## Gotchas

- Since #760, raising, acknowledging and clearing an Alarm each send `cook_changed`, and an open
  Cook page reads the Cook again by itself. Never reload in this journey: a reload would hide a
  missing announcement.
- Smoker out of Range and Food Probe Lost are not proven here yet. Smoker out of Range needs
  Smoker Ready first (send in-range Readings, then out-of-range ones).
- Alarms also push Notifications to the User's phone when it is registered; the Verification
  Device's Cooks belong to whoever runs the journey.
