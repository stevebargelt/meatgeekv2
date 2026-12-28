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
  planned: every `workflow_run` source in `.github/workflows/*.yml` (`on.workflow_run.workflows`) has a
  `-[event]->` edge in the Delivery pipeline from the element of that workflow to the element of the file
  (a third script beside `check-complete.mjs`, run by `npm run check`). Two passes in a row fixed a missing
  or stale workflow trigger (#1091 Agent promote; 2026-12-28 Agent fix, Agent promote's edges, the live
  proof's push trigger).
- **Last verified:** 2026-12-28 (weekly pass), changed: the pipeline view's required checks (`check` and `ios`), the live proof's push trigger and the web deploy's staging; `ios.yml`'s two script paths; the live proof's `report` job; Agent fix, and the `workflow_run` edges into and out of the Agent runner. Not yet drawn: the clients' no-answer request policy (#1037, #1043), `libs/live-proofs`, bootstrap's `LIVE_PROOF_ENV` and fixed `<sim>-ios` identity (#1094; no workflow here reads them yet).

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
  `no-real-time-guard` job). Three passes in a row found an emitted name the doc lacked (#777 the `claimDevice`
  span; #824 the `connection lookup failed` warning; 2026-12-21 every other API warning and error, now in the
  "Failure log lines" table).
- **Last verified:** 2026-12-28 (weekly pass), clean: every alert, budget, workbook panel, span, metric and failure log line matched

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
- **Last verified:** 2026-12-28 (weekly pass), clean: scripts, flags, exit codes, units, step order, claim and release matched

## Not yet mapped

- `AGENTS.md`: commands, paths and checks it names; source: `package.json`, `.github/workflows/ci.yml`, the tree.
- `apps/ios/README.md`: build, test and phone-check steps; source: `apps/ios/`, `.github/workflows/ios.yml`.
- `docs/infrastructure/bootstrap-runbook.md`: bootstrap steps; source: `apps/infrastructure/bootstrap/`.
- `docs/development/live-acceptance.md`: the live proofs; source: `apps/api/acceptance/`, `apps/web-e2e/live/`, `app-deploy-dev.yml`.
- `libs/api-specs/README.md`: contract rules; already partly enforced by `contract.spec.ts`.
