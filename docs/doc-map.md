# Doc map

The docs that describe the running system, each with the source it must agree with.
`/maintain-docs` walks this map and `/create-doc-map` writes it (both from the
[StevieB skills](https://github.com/stevebargelt/stevieb-skills)).

## Architecture model

- **Doc:** `docs/architecture/likec4/*.c4`
- **Source:** `apps/api/src/main.ts`, `apps/api/src/functions/**`, `libs/api-specs/spec/**`,
  `apps/web/src/**`, `apps/ios/MeatGeek*/**`, `apps/data-pusher/**`, `apps/device-controller/**`,
  `apps/infrastructure/**/*.tf`
- **Claims:**
  - every part of the API, web app, iOS app and Device the model draws exists, and each
    relationship (what it reads, writes, pushes or calls) is what the code does;
  - every Azure resource drawn exists in Terraform under the name the model gives it;
  - `#live` only on what is on `main` and deployed; `#decided`, `#notBuilt`, `#scaffold` as
    README.md's honesty convention says;
  - issue numbers and figures in descriptions (intervals, thresholds, sampling) match the code.
- **Watch:** `apps/api/src/**`, `apps/web/src/**`, `apps/ios/**`, `apps/data-pusher/**`,
  `apps/device-controller/**`, `apps/infrastructure/**`, `libs/api-specs/spec/**`
- **Enforced by:** `npm --prefix docs/architecture/likec4 run check`: the model is valid, live
  and decided are kept apart, and every API timer, trigger and SignalR message is named.
  Check by hand what it does not: relationships, resources, figures.
  planned: each operation in `libs/api-specs/spec/openapi.yaml` named on a component, and
  each client's calls on its edge (the first pass found four cook routes missing; the
  second found GET /health/apns off its component and six client calls off their edges).
  It would list the spec's operationIds, the web's `api.<METHOD>('<path>')` calls and the
  iOS `api.<operationId>(` calls, and fail on any not named in `model.c4`; it joins
  `npm --prefix docs/architecture/likec4 run check` beside `check-complete.mjs`.
- **Last verified:** 2026-12-04 (weekly pass), changed in this PR (controller window, Easy Auth clients, client routes, GET /health/apns)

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
- **Last verified:** 2026-12-04 (weekly pass), changed in this PR (the `claimDevice` span)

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
- **Last verified:** 2026-12-04 (weekly pass), clean

## Not yet mapped

- `AGENTS.md`: commands, paths and checks it names; source: `package.json`, `.github/workflows/ci.yml`, the tree.
- `apps/ios/README.md`: build, test and phone-check steps; source: `apps/ios/`, `.github/workflows/ios.yml`.
- `docs/infrastructure/bootstrap-runbook.md`: bootstrap steps; source: `apps/infrastructure/bootstrap/`.
- `docs/development/live-acceptance.md`: the live proofs; source: `apps/api/acceptance/`, `apps/web-e2e/live/`, `app-deploy-dev.yml`.
- `libs/api-specs/README.md`: contract rules; already partly enforced by `contract.spec.ts`.
