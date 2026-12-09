# Always-on in dev: uptime probes and warm instances

The dev environment (`meatgeek-v2-dev-rg`, and the web app on Vercel that runs against it) gets nothing that runs, or is paid for, around the clock just to keep it fast or to watch that it's up. That means:

- no synthetic uptime or availability checks (Azure availability tests, scheduled probes);
- no always-ready or warm Function App instances to hide cold starts.

A cold start in dev (about 2.5 s on a new Flex Consumption instance, before the handler's first log line) is expected. So is learning that dev is down the next time someone uses it.

## Why this is out of scope

**Dev serves one owner, not users.** Nobody depends on dev being up between the owner's own sessions. A failure found when the owner opens the app, or when a test run touches it, costs nothing a probe would have saved.

**A probe in dev can't see past Easy Auth.** Every API route, the health routes included, sits behind Easy Auth's platform-level `Return401`. `libs/api-interfaces/src/lib/infra-security-posture.spec.ts` forbids an anonymous carve-out for health, so an unauthenticated probe only ever proves that Easy Auth answered with a 401. An authenticated probe would need its own identity and secret, which is more surface for a signal dev doesn't need.

**Dev is already exercised where it matters:**

- every merge to `main` runs `api:acceptance` and the live browser proof against the deployed API (`app-deploy-dev.yml`);
- `ios-live-proof.yml` drives the app against dev every day;
- the traffic-driven alerts in `apps/infrastructure/modules/monitoring/` (for example `api-success` and `function-failure-rate`) fire when real requests fail, as `api-success` did in the IoT Hub incident on 2026-12-06.

**The cost is per app, and the owner runs many apps.** An Azure standard availability test costs $0.0005 per run. #843's proposal (2 URLs, 2 locations, every 5 minutes) is about 34,560 runs, or ~$17, a month for one app. An always-ready instance costs more. Across a portfolio of 10–20 prototypes either is real money, and dev doesn't earn it back.

## What is not covered by this

Prod. Whether prod gets an uptime check, an authenticated synthetic journey, or always-ready instances is decided when prod is activated (#221), not here.

## Prior requests

- #838: "getDevices API is slow (p95 ~2–2.7 s)": the slow tail is Flex Consumption cold start; warm instances declined for dev.
- #843: "Add a synthetic uptime check for the API and the web app".
