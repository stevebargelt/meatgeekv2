# Alarms

While a Cook is active, its page shows each open Alarm above the Cook's fields, and the User
acknowledges it there. An Alarm clears by itself when its cause ends; cleared Alarms are not
shown. A finished Cook shows no Alarms, even when its stored Cook has some.

## Sub-features

- `device-silent` `Device Silent: not Live for 2 minutes, since <time>`: the Device sent no
  Reading for 3 reading intervals (not Live), and stayed that way for 2 minutes. The API's
  30 s timer `deviceSilentAlarms` raises it (#756). A Reading clears it. Timing is by the
  server's arrival time; a Cook that hears nothing after its start gets it about 2–2.5 minutes
  after the start.
- `smoker-out-of-range` `Smoker out of Range at <temp> (target <temp>), since …`: needs a Smoker
  target and Smoker Ready (two Readings in a row inside target ± range; ±25 °F unless the User
  set a default). Raised once the Smoker has read outside the range on every Reading for
  2 minutes, by Reading timestamps; an inside Reading restarts the count. It is raised on a
  Reading, never by the clock. Cleared by two Readings in a row back inside, a Smoker target
  change, or Stop.
- `food-probe-lost` `Food Probe Lost for <Cut> on Food Port N, since …`: a Food Port with a Cut
  sends no temperature on every Reading for 30 s, by Reading timestamps (#621). Cleared by two
  Readings in a row with a temperature on that port, or when the Cut leaves the port; once the
  Cut is gone the Alarm reads `Food Probe Lost on Food Port N, since …`.
- `acknowledge` `button "Acknowledge"` in the Alarm → `POST /cooks/{id}/alarms/{alarmId}/acknowledge`
  (percent-encode the id: it contains `:`); the Alarm then reads `Acknowledged <time>` and stays
  until it clears. It answers 200 also when already acknowledged or cleared, 404 for an unknown
  Alarm, 409 when the Cook is not running. Acknowledging stops the Notification's repeats.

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
  start. PASS again on 2026-12-07 at 9e716c32 (`dist/.verify/20261207T014805Z-17005`): 0 Cook reads in
  phase 1, the Alarm showed with 1 read and cleared 22 s after the next Reading. The attempt before it
  failed in phase 4 because IoT Hub refused the Device's connection (simdevice exited 1), and its stop
  answered 503 (start-stop-cook.md, `twin-retry`). On 2026-12-27 at 343b0cc0 it failed phase 1 with
  1 Cook read: the first connect's catch-up read (#872) landed after the journey began counting.
  The journey now waits for the opening read and that catch-up read, and for the live panel to
  leave `connecting`, before phase 1; it then PASSed (`dist/.verify/20261227T091946Z-19045`: 0
  reads in phase 1, the Alarm showed with 1 read, and the next Reading cleared it).
- **Fails when** a Reading announces `cook_changed` when nothing the Owner sees changed: phase 1
  failed on dev 2026-12-05 (owner check 760.2, #784), before #785. A Cook with no Cuts
  announced on its first Reading.
- **Fails when** the Cook page hides open Alarms (`cook-detail-page.tsx`): the API raises it but the page never shows it. Shown on dev 2026-12-04 by a local break, then PASS once reverted
  (`dist/.verify/20261204T173613Z-9686`).

## Gotchas

- Since #760, raising, acknowledging and clearing an Alarm each send `cook_changed`, and an open
  Cook page reads the Cook again by itself. Never reload in this journey: a reload would hide a
  missing announcement.
- Since #872 the page also reads the Cook (and the chart and latest Reading) on every connect,
  the first one included. A count of Cook reads starts only after that catch-up read; a
  reconnect during the phase adds one more read that is not an announcement.
- The Device Silent journey's Cook has no Smoker target, on purpose. With a target near 225 °F,
  Smoker Ready comes on the second Reading and announces `cook_changed`, and phase 1's
  "0 Cook reads" fails.
- Smoker out of Range and Food Probe Lost have no journey; the recipe below was driven on dev on
  2026-12-07 with the Cook started through the API and its page open: Food Probe Lost showed 33 s after
  the first Reading, Smoker out of Range 134 s into the 300 °F Readings
  (`Smoker out of Range at 300 °F (target 225 °F), since …`), the page's Acknowledge set
  `acknowledgedAt`, and both cleared 4 s after the in-range Readings, with no reload. Recipe, on one Cook started with
  `Smoker target (°F)` 225 and a Cut on Food Port 1 (keep the page open):
  `simdevice --twin --count 20 --interval 2s --no-food 1` gives Smoker Ready and, about 30 s in,
  `data-kind="foodProbeLost"`; then `simdevice --twin --count 62 --interval 2s --smoker 300 --no-food 1`
  gives `smokerOutOfRange` after 2 minutes; `simdevice --twin --count 2 --interval 2s --smoker 225`
  clears both. simdevice never sends Food 3 or 4, so a Cut there raises Food Probe Lost with no
  flag. Do not shorten the waits with `--start`/`--step`: Readings stamped ahead of the clock make
  later ones count for nothing until the clock catches up, and the Alarm never clears.
- Alarms also push time-sensitive Notifications (category `ALARM_RAISED`, with an Acknowledge
  action) to the Owner's registered phones every 2 minutes until acknowledged or cleared; the
  title is `<Cook>: Device Silent, not Live for 2 minutes`,
  `<Cook>: Food Probe Lost for <Cut> on Food Port N`, …. The Verification Device's Cooks belong to whoever
  runs the journey, so their phone gets them. simdevice cannot drive the Notification, its
  action or the Lock-screen line: those need a registered iPhone.

## iOS

Open Alarms show above everything on an Active Cook's screen, under `Alarm`:
`cookDetail.alarm.<id>` reads `Device Silent: not Live for 2 minutes`, `Smoker out of Range at
<temp> (target <temp>)` or `Food Probe Lost: <Cut> on Food Port N` (no `since`), with
`Acknowledge` (`Acknowledging…`; `cookDetail.acknowledgeAlarm.<id>`), then `Acknowledged` with no
time; a failure shows in `cookDetail.acknowledgeAlarmProblem`. The Lock-screen Live Activity
shows only Smoker out of Range (red, then `· Acknowledged`). No `ios.sh drive` covers Alarms.
