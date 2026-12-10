# Doc map

The docs that describe the running system, each with the source it must agree with.
`/maintain-docs` walks this map and `/create-doc-map` writes it (both from the
[Kit](https://github.com/stevebargelt/stevieb-kit)).

## Architecture model

- **Doc:** `docs/architecture/likec4/*.c4`
- **Source:** `apps/api/src/main.ts`, `apps/api/src/functions/**`, `libs/api-specs/spec/**`,
  `apps/web/src/**`, `apps/ios/MeatGeek*/**`, `apps/data-pusher/**`, `apps/device-controller/**`,
  `apps/infrastructure/**/*.tf`, `.github/workflows/**`, `docs/monitoring/observability.md`
  (external services such as Sentry)
- **Claims:**
  - every part of the API, web app, iOS app and Device the model draws exists, and each
    relationship (what it reads, writes, pushes or calls) is what the code does;
  - every Azure resource drawn exists in Terraform under the name the model gives it;
  - `#live` only on what is on `main` and deployed; `#decided`, `#notBuilt`, `#scaffold` as
    README.md's honesty convention says;
  - issue numbers and figures in descriptions (intervals, thresholds, sampling) match the code;
  - the Delivery pipeline (`delivery`) names every workflow file in `.github/workflows/` on the
    element that is that workflow, or `scripts/complete-allowlist.json` gives the reason it
    does not, and each element's triggers, jobs and gates are what its workflow does;
  - every external service the apps send to (Sentry from the iOS app) is an element with an
    edge saying what is sent and what is not.
- **Watch:** `apps/api/src/**`, `apps/web/src/**`, `apps/ios/**`, `apps/data-pusher/**`,
  `apps/device-controller/**`, `apps/infrastructure/**`, `libs/api-specs/spec/**`,
  `.github/workflows/**`, `docs/monitoring/observability.md`
- **Enforced by:** `npm --prefix docs/architecture/likec4 run check`: the model is valid, live
  and decided are kept apart, and every API timer, trigger, SignalR message and workflow file
  is named (`check-complete.mjs`; workflow files since #867). `check-operations.mjs` (#810) fails when an operationId in
  `libs/api-specs/spec/` is not named inside the API element, or an operation the web
  (`api.<METHOD>('<path>')`) or iOS (`api.<operationId>(`) client calls is not named on that
  client's edges to the API.
  Check by hand what it does not: relationships, resources, figures.
- **Last verified:** 2026-12-10, changed in #867 (Sentry and its edge from the iOS app; the iOS app's OpenTelemetry Swift and Sentry Cocoa versions; the Delivery pipeline checked against every workflow: `ci`'s jobs and iOS targets, the apply's destroy guard, and the web and prod deploys, dev-apply watch, mutation testing, architecture site, collector release, HAT and case, and agent runner drawn)

## Observability

- **Doc:** `docs/monitoring/observability.md`
- **Source:** `apps/infrastructure/modules/monitoring/**/*.tf`,
  `apps/infrastructure/modules/*/main.tf` (other alerts and budgets), `apps/api/src/**` (spans,
  metrics, log lines), `apps/data-pusher/**` and `apps/device-controller/**` (Device metrics),
  `apps/web/src/**` and `apps/ios/**` (RUM)
- **Claims:**
  - every alert Terraform defines has a section, and each section's name, severity, query,
    threshold, window and frequency match Terraform;
  - every section names an alert Terraform defines (no section for a removed alert);
  - every metric, span and log line the doc names is emitted by the code it points at, with
    that name and those attributes;
  - the workbook section lists the panels `modules/monitoring/workbook.tf` defines;
  - budgets: amounts and thresholds match Terraform.
- **Watch:** `apps/infrastructure/**`, `apps/api/src/**`, `apps/data-pusher/**`,
  `apps/device-controller/**`, `apps/web/src/**`, `apps/ios/**`
- **Enforced by:** none yet. Candidate: alert names and severities in Terraform against the
  doc's `###` headings.
  planned: every span name the API starts and every `context.warn` / `context.error` message prefix under
  `apps/api/src/functions/**` appears in this doc (a script beside `tools/lint-baseline`, run by the
  `no-real-time-guard` job). Two passes in a row found an emitted name the doc lacked (#777 the `claimDevice`
  span; #824 the `connection lookup failed` warning).
- **Last verified:** 2026-12-07 (weekly pass), changed in #824 (GET /devices/{id} twin row, IoT Hub connection panel, the #806 lookup warning)

## Device runbook

- **Doc:** `docs/devices/runbook.md`
- **Source:** `apps/data-pusher/deploy/**` (onboard, enrol, remote-install, revoke, delete,
  the systemd units and watchdog), `apps/data-pusher/cmd/**`, `apps/device-controller/**`,
  `apps/collector/**`, `apps/api/src/functions/devices/**` (claim, release)
- **Claims:**
  - every script, flag, environment variable and exit code the doc names exists with that
    meaning in the script it names;
  - every systemd unit and file path named exists in `deploy/` with that name;
  - the onboard, claim, release and revoke steps run in the order the scripts require;
  - claim and release behave as the API does (codes, what release keeps or deletes).
- **Watch:** `apps/data-pusher/**`, `apps/device-controller/**`, `apps/collector/**`,
  `apps/api/src/functions/devices/**`
- **Enforced by:** none yet. The deploy scripts' Go tests (`onboard_test.go`,
  `scripts_test.go`) prove the scripts, not the doc.
- **Last verified:** 2026-12-07 (weekly pass), clean

## Not yet mapped

- `AGENTS.md`: commands, paths and checks it names; source: `package.json`, `.github/workflows/ci.yml`, the tree.
- `apps/ios/README.md`: build, test and phone-check steps; source: `apps/ios/`, `.github/workflows/ios.yml`.
- `docs/infrastructure/bootstrap-runbook.md`: bootstrap steps; source: `apps/infrastructure/bootstrap/`.
- `docs/development/live-acceptance.md`: the live proofs; source: `apps/api/acceptance/`, `apps/web-e2e/live/`, `app-deploy-dev.yml`.
- `libs/api-specs/README.md`: contract rules; already partly enforced by `contract.spec.ts`.
