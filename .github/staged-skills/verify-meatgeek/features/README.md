# MeatGeek verification map

The maintained source for verifying what a MeatGeek User does in the web app and the iOS
app. Read this index, then use the feature's file as the recipe (each has an iOS section
where the app differs). Launch, doctor, drive and cleanup are in
`../SKILL.md`.

## Baseline preconditions

- `verify.sh doctor` passes: `az` in the dev tenant, the dev API answers, :4200 is this
  run's build of HEAD.
- Journeys that make the Device send or read its twin (claim, release, start-stop, Cuts,
  Alarms) run `apps/data-pusher/dist/simdevice`: build it once per checkout with
  `make -C apps/data-pusher build`.
- The signed-in User is whoever `az` is signed in as. Their Devices and Cooks are real dev
  data. Read-only journeys need nothing more.
- Mutating journeys (claim, start, stop, change, acknowledge, rename, release) need the
  **Verification Device** below, claimed by this User. Without it they report
  `precondition unmet` and stop. They never fall back to the owner's Pi.

## Verification Device

A simulated Device that belongs to verification, never to a person:
`meatgeek-dev-verify`, its key in `~/.meatgeek-verify/meatgeek-dev-verify/` (outside the
repo, never pasted anywhere). Enrolling it writes a DPS enrollment and an IoT Hub device in
dev, so the **owner** does it once:

```bash
make -C apps/data-pusher build
D=meatgeek-dev-verify; SD="$HOME/.meatgeek-verify/$D"; mkdir -p "$HOME/.meatgeek-verify"
apps/data-pusher/dist/simdevice identity init --device-id $D --state-dir "$SD" > "$SD.pem"
apps/data-pusher/deploy/enrol-device.sh --device-id $D --certificate "$SD.pem"
```

A pipeline agent run has its own, `meatgeek-dev-agent-verify`, from its kit (SKILL.md, _In a
pipeline agent run_). `scripts/device.sh` prints the env for whichever applies; the journeys
and `ios.sh` read it themselves. By hand:

```bash
eval "$(.claude/skills/verify-meatgeek/scripts/device.sh)"   # MEATGEEK_DEVICE_ID, _STATE_DIR, _DPS_ID_SCOPE
apps/data-pusher/dist/simdevice --twin --count 0                     # reads its twin: cook, claim state
apps/data-pusher/dist/simdevice claim-code --state-dir "$MEATGEEK_STATE_DIR"   # its claim code (JSON); never log it
apps/data-pusher/dist/simdevice --count 20 --interval 2s --smoker 231 # Readings a User can see arrive
```

## Driving conventions

- Start from the Devices page `web.mjs` lands on after sign-in.
- Prefer roles and accessible names: `navigation "Main"`, `link "Cooks"`,
  `form "Start a cook on <Device name>"`, `button "Stop cook"`, `region "Cuts"`. Test ids
  only where the app has no name: `device-connection`, `cook-live-panel`, `live-badge`,
  `cook-chart`.
- Wait on events (`expect(...).toBeVisible()`, `toHaveURL`), never on time.
- Undo what the journey did: stop the Cook it started, release a Device only if it claimed it.

## Proof and skip reporting

- A `shot` of the action and one of the resulting state, plus a second read of the stored
  value through `api(...)` for every mutation.
- `api-calls.log` shows the real API answered (status per call); quote the relevant lines.
- An unmet precondition is a failure with its reason (`precondition unmet: …`), not a pass
  through another entry point.

## Features

- [Devices](./devices.md): the Devices page, connection state, rename and release (Retry after a twin failure, #1049).
  **Proven** (rename, release) by `journeys/rename-release.mjs`.
- [Claim a Device](./claim-device.md): claim by Device ID and claim code, wrong-code error.
  **Proven** by `journeys/claim-device.mjs`. iOS: claimed inside `ios.sh drive start-stop` when unclaimed (proven 2026-12-04: it names the
  Device `iOS acceptance smoker`; rename it back with `verify.sh api PATCH`).
- [Start and stop a Cook](./start-stop-cook.md): start from a Device or the Cooks page, live
  panel, stop. **Proven** (from the Device row) by `journeys/start-stop-cook.mjs`; iOS by
  `ios.sh drive start-stop`.
- [Cook history](./cook-history.md): the Cooks list and a finished Cook's page and chart.
  **Proven** by `journeys/cook-history.mjs` (also against the deployed app with
  `--base https://meatgeekv2-web.vercel.app`); iOS by `ios.sh drive cook-history`.
- [Cuts and Milestones](./cuts-milestones.md): Cuts on the start form, a Milestone reached by
  Readings, Acknowledge, Edit targets (#1069). **Proven** by `journeys/cuts-milestones.mjs` (dev,
  2026-12-04, after #734); starting from the Cooks page with weight and a Milestone's Smoker
  target, and a stopped Cook being read-only, by `journeys/start-with-cut-read-only.mjs`
  (dev, 2026-12-05); iOS (an open Cook screen follows `cook_changed`, #737) by
  `ios.sh drive cuts-milestones`.
- [Alarms](./alarms.md): open Alarms on an Active Cook (Device Silent, Smoker out of Range,
  Food Probe Lost) and Acknowledge. Device Silent by `journeys/device-silent-alarm.mjs`;
  the other two by the recipe in its Gotchas.
- [Web telemetry](./observability.md): traceparent on API calls, browser RUM, one trace from
  browser to API, a failed call's Trace ID, `reading_to_screen_ms`. **Proven** by
  `journeys/rum-trace.mjs` (dev, 2026-12-05 and 2026-12-07) plus the App Insights queries on its page.

Not mapped, because a simulator and simdevice cannot reach them: push Notifications (Milestone
reached, Smoker Ready, Alarms) with their Acknowledge action, and the Lock-screen Live
Activity (`apps/ios/MeatGeek/SystemNotifications.swift`, `apps/api/src/functions/cooks/notifications/`,
`cook-activity.ts`). They need an iPhone registered for this User, so the owner checks them
on the phone.
