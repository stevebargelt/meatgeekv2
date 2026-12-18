# MeatGeek V2: guide for engineers and agents

MeatGeek V2 monitors BBQ temperatures and manages cooks. A device (a Raspberry Pi, or `simdevice` in dev) sends
readings to Azure IoT Hub; an Azure Functions API stores them in Cosmos DB and pushes them over SignalR to a React web
app and a native iOS app. Azure is managed with Terraform: dev is live and applied by CI; prod is API-only and its
deploy is switched off.

## Layout

An Nx 19 monorepo with npm workspaces (`apps/*`, `libs/*`). CI uses Node 24. `package.json` pins npm 10.9.8 in
`packageManager`; `corepack npm <args>` runs that version (plain `corepack enable` does not shim npm).

| Path                                                           | What it is                                                                                                                                                                         | Toolchain                    |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `apps/api`                                                     | Azure Functions API (Node v4 programming model)                                                                                                                                    | TypeScript, webpack, Jest    |
| `apps/web`                                                     | Web client; Vercel serves it, `web-deploy-prod.yml` deploys it                                                                                                                     | React 18, Vite, Jest         |
| `apps/web-e2e`                                                 | Browser tests of `web`: offline main path (`src/`) and the live proof (`live/`)                                                                                                    | Playwright; Jest for helpers |
| `apps/ios`                                                     | Native iPhone client. Not an Nx project                                                                                                                                            | Swift, Xcode 26, SwiftPM     |
| `apps/hat`                                                     | The Device's printed board: schematic as code, netlist test, BOM. Not an Nx project; `apps/hat/check.sh`, `apps/hat/fab.sh`                                                        | Python, KiCad 10             |
| `apps/case`                                                    | The Device's 3D-printed case, as code: parts placed from the HAT's board file, tests, STL and 3MF. Not an Nx project; `apps/case/check.sh`, `apps/case/build.sh` (need `uv`)       | Python 3.13, CadQuery        |
| `apps/collector`                                               | The Device's slim OpenTelemetry Collector: OCB manifest, sample config, release build for arm64 and armv7. Not an Nx project; `apps/collector/check.sh`, `apps/collector/build.sh` | OCB, Go, Node test runner    |
| `apps/data-pusher`                                             | Device service that sends readings to IoT Hub; `cmd/simdevice` is the dev device                                                                                                   | Go, Make                     |
| `apps/device-controller`                                       | Raspberry Pi temperature controller                                                                                                                                                | Go, Make                     |
| `apps/infrastructure`                                          | Terraform root and `modules/`, bootstrap, deploy-gate scripts and their fixtures                                                                                                   | Terraform ~1.9, bash, Node   |
| `libs/api-specs`                                               | OpenAPI 3.0 contract: the only thing API, web and iOS share                                                                                                                        | YAML, TypeScript             |
| `libs/api-interfaces`                                          | Shared TypeScript types (`@meatgeekv2/api-interfaces`)                                                                                                                             | TypeScript                   |
| `libs/live-proofs`                                             | The live proofs' bounded poll and Device driver (`@meatgeekv2/live-proofs`): every wait, and how simdevice is driven                                                               | TypeScript                   |
| `docs/architecture/likec4`                                     | Architecture model; its own npm package, outside the workspaces                                                                                                                    | LikeC4                       |
| `tools/no-real-time`, `tools/test-repeat`, `tools/bounded-run` | Guard against real time in tests; runner that repeats suites; time limit and retry for a CI step                                                                                   | Node                         |
| `tools/owner-checks`                                           | The owner's phone and Pi checks as one command: `tools/owner-checks/run <id>` sets up dev, then asks y/n ([owner checks](docs/development/owner-checks.md))                        | Node                         |

## Commands

Run from the repository root. Install: `corepack npm ci`.

Before every push: `bash tools/agent-precheck.sh` (lint, test, typecheck and build for each Nx project the branch
changes, the lint baseline over every TypeScript project, the no-real-time guard, and `prettier --check` on the files
the branch changes). Go, Terraform and iOS checks are below. Fix formatting with `npx prettier --write <file>`;
`.prettierignore` lists what Prettier skips. CI's `lint-and-test` (its `api` leg) runs the same Prettier check:
`bash tools/format-check/check-changed.sh <base>`.

TypeScript projects (`api`, `web`, `web-e2e`, `api-interfaces`, `api-specs`, `live-proofs`). CI's
`lint-and-test` job runs these two per project; the third line runs them for all six:

```sh
npx nx lint <project>
npx nx test <project> --coverage
npx nx run-many -t lint test -p api web web-e2e api-interfaces api-specs live-proofs
```

- `nx lint` runs `tools/lint-baseline/check.mjs` for the project: ESLint plus the type-aware rules held to
  `tools/lint-baseline/baseline.json`, which only shrinks. In `api`, `web`, `api-interfaces`, `api-specs` and `live-proofs` it then
  runs knip (`knip.json`), which fails on an unused export (in the three libraries, also one their index re-exports and no
  app imports; their `lint` runs knip over the whole repository to see those imports). See [lint baseline](tools/lint-baseline/README.md).
- Build: `npx nx build api` and `npx nx build web` (CI's `build-typescript` job builds these two).
- Type-check: `npx nx typecheck web` and `npx nx typecheck web-e2e`. `web:build` and `web:test` depend on
  `web:typecheck`. The other projects have no `typecheck` target; their build and ts-jest catch type errors.
- One test file: `npx nx test api --testFile=apps/api/src/functions/health/cosmos-health.spec.ts`.
- Mutation testing (StrykerJS, `api` and `web`, not in CI): `npx nx run api:mutate` mutates the whole project. Add
  `--mutate apps/api/src/<path>.ts:<start>-<end>` to mutate only those lines (60 lines of one file: about a minute);
  several ranges go in that one flag, comma-separated (a second `--mutate` replaces the first).
  The whole-project run skips spec files, `*.testing.ts` fakes and `src/main.ts` (route registration); `--mutate`
  replaces that list, so pass only source files. It runs `nx test api`'s suite minus `apps/api/acceptance/`, and
  skips the tests that read source text (Stryker sets `STRYKER_MUTATOR_WORKER`). Reports and the incremental file
  go to the untracked `reports/stryker/api/`. `npx nx run web:mutate` does the same for `web`: it skips spec files,
  `src/test/` and the two entry points (`src/main.tsx`, `src/silent-renew/main.ts`), runs `nx test web`'s suite
  through `apps/web/stryker.jest.config.ts` (the same config with the test environment wrapped for Stryker), and
  writes to `reports/stryker/web/`. Reading and fixing the mutation comment's findings, and suppressing an
  equivalent mutant: [mutation testing](docs/development/mutation-testing.md).
- Browser tests (CI's `web-e2e` job): `npx playwright install chromium`, then `npx nx e2e web-e2e`.
- Needs a Cosmos DB emulator: `npx nx run api:test-emulator` runs the `*.emulator.spec.ts` files against
  `COSMOS_EMULATOR_ENDPOINT`. CI runs it on `windows-2025`; see [the emulator tier](docs/development/ci-cd.md#cosmos-emulator-tier-har-12).
- Needs the live dev deployment and the acceptance identity, so it runs only in Deploy Dev App:
  `npx nx run api:acceptance` and `npx nx e2e-live web-e2e`. See [live acceptance](docs/development/live-acceptance.md).

Go (CI's `build-go` job; CI does not lint Go). `make test` is `go test -race`, plus `-tags testserver` in device-controller:

```sh
cd apps/data-pusher && make build && make test && make build-arm
cd apps/device-controller && make build && make test && make build-arm   # make build needs Linux (go-gpiocdev)
cd apps/data-pusher && go test -race -run TestClaimCode_Pusher ./cmd/   # one test
```

Go mutation testing (Gremlins 0.6, `go install github.com/go-gremlins/gremlins/cmd/gremlins@v0.6.0`): the changed
lines of a branch, the way the `mutation` workflow runs it, are `git diff -U0 origin/main... > /tmp/pr.diff && node
tools/mutation/ci.mjs pr --diff /tmp/pr.diff --base origin/main --out /tmp/mutation`. See
[tools/mutation/README.md](tools/mutation/README.md#go-modules-gremlins).

Terraform (CI's `validate-infrastructure` job; no Azure credential, no remote state):

```sh
cd apps/infrastructure
terraform fmt -check -recursive
terraform init -backend=false -input=false -lockfile=readonly
terraform validate
terraform test
bash scripts/tf-static-checks.sh
terraform -chdir=modules/cosmos-db init -backend=false -input=false -lockfile=readonly   # one module
terraform -chdir=modules/cosmos-db test
```

The job also runs each tested module, the bootstrap tests and the gate fixtures: `node tools/test-repeat/test-repeat.mjs
list` prints each with its command. The `infrastructure` Nx targets `init`, `plan`, `apply`, `destroy` use real state.

iOS (needs a Mac with Xcode 26 and an iPhone 17 simulator; the `iOS` workflow, `ios.yml`, starts on every pull request
and builds on `macos-26` only when it or a push touches `apps/ios/**`, `libs/api-specs/spec/**`, `ios.yml` or the two
scripts its macOS jobs run, `.github/scripts/ios-check-targets.sh` and `ios-pick-simulator.sh`):

```sh
xcodebuild test -project apps/ios/MeatGeek.xcodeproj -scheme MeatGeek \
  -destination 'platform=iOS Simulator,name=iPhone 17,OS=latest' -skipPackagePluginValidation
```

Add `-only-testing:MeatGeekKitTests` for one target. CI also fails if a test target it ran ran zero tests. On a pull
request it runs `MeatGeekUITests` only when the pull request changes `apps/ios/MeatGeek/` or `apps/ios/MeatGeekUITests/`;
a push to `main` always runs them.

Other CI checks (`test-repeat.yml` runs, nightly on `main`, each suite changed since its last run 50 times; the last line
is that, locally):

```sh
node tools/no-real-time/check.mjs                      # no-real-time-guard job
node tools/bounded-run/run-tests.mjs                   # no-real-time-guard job: the Lint step's time limit
node tools/owner-checks/run-tests.mjs                  # no-real-time-guard job: the owner-check runner
node tools/lint-baseline/run-tests.mjs                 # no-real-time-guard job: the lint baseline's own tests
bash tools/shell-checks/shellcheck.sh                  # shellcheck job; tools: tools/shell-checks/install-tools.sh DIR
bash tools/shell-checks/workflows.sh                   # workflow-lint job (actionlint, zizmor)
bash tools/shell-checks/portability.sh run /bin/bash   # shell-portability job (macOS bash 3.2, dash)
npm ci --prefix docs/architecture/likec4 && npm --prefix docs/architecture/likec4 run check   # architecture-model
node tools/test-repeat/test-repeat.mjs run utils --runs 20
```

## Conventions

Review rules (stored shapes, clear-then-set, claims, fakes, units): [CODING_STANDARDS.md](CODING_STANDARDS.md).

- Commit subject: `type(scope): <what changed>`, e.g. `fix(ios): sign-in always uses the system browser`. Types in
  use: `feat`, `fix`, `docs`, `chore`, `ci`, `refactor`. The squash merge appends `(#<pr>)`. A pull request that
  finishes a GitHub issue says `Closes #<n>` in its body. One that does only part of an issue says `Part of #<n>`,
  and nowhere in its title, body or commits puts `close`, `closes`, `closed`, `fix`, `fixes`, `fixed`, `resolve`,
  `resolves` or `resolved` before a reference to the issue (`#<n>`, `owner/repo#<n>` or its URL, a colon between
  them included). GitHub closes the issue on merge even when the phrase is negated, quoted, in backticks or retells an
  earlier mistake ("does not close #<n>"). Older subjects carry `HAR-<n>` or `MG-<n>`: ids from
  trackers this repository no longer uses.
- Where tests live: `*.spec.ts` next to the source; `*.emulator.spec.ts` only for the emulator tier (excluded from
  `nx test api`); the live API suite in `apps/api/acceptance/`; the live browser proof in `apps/web-e2e/live/`; Go
  `*_test.go` next to the package; Terraform `*.tftest.hcl` under `tests/` of the root or a module (CI finds new ones
  on its own); iOS in the `apps/ios/MeatGeek*Tests` targets.
- No test depends on real time: `no-real-time-guard` fails on sleeps, real timeouts and wall-clock assertions.
  Exceptions: `tools/no-real-time/exceptions.json`. See [deterministic tests](docs/development/deterministic-tests.md).
- The API and the contract must agree. `apps/api/src/contract/contract.spec.ts` (in `nx test api`) fails when a route
  registered in `apps/api/src/main.ts` is missing from the spec or the reverse, when an operation lacks `bearerAuth`
  or a `401`, or when error codes or SignalR messages differ from the spec. See [api-specs](libs/api-specs/README.md).
- Generated files:
  - After any change under `libs/api-specs/spec/`, run `npx nx run api-specs:bundle-ios` and commit
    `apps/ios/MeatGeekKit/Sources/MeatGeekAPI/openapi.yaml`. `nx test api-specs` fails while it is stale.
  - `libs/api-specs/src/generated/` is not committed. `npx nx generate-types api-specs` writes it, and `web`'s
    build, lint, typecheck and test run it first; so do `api`'s and `api-specs`' targets, since the API reads the
    contract's `LIVE_WINDOW_INTERVALS` (`libs/api-specs/src/index.ts`, typed by the generated schema).
- Lockfiles: write `package-lock.json` with the pinned npm (`corepack npm install ...`); see
  [npm and the lockfile](docs/development/ci-cd.md#npm-and-the-lockfile).
  Terraform providers are locked by committed `.terraform.lock.hcl` files (root and each tested module), and CI inits
  with `-lockfile=readonly`, so a provider change updates the lock file in the same pull request.
- Secrets never enter the repository. Local API settings go in the untracked `apps/api/local.settings.json` or in
  environment variables.
- Checks required to merge (branch protection on `main`): `check`, the last job in `ci.yml`, and `ios`, the last job
  in `ios.yml` (#869). `check` needs every other
  CI/CD Pipeline job and fails when any of them failed or was cancelled; a skipped job counts as passing
  (`shell-portability` runs on a pull request or a push to `main` only when it changes a shell script; see
  [shell checks](docs/development/ci-cd.md#shell-and-workflow-checks)). A new job in `ci.yml` goes in `check`'s
  `needs` (`libs/api-interfaces/src/lib/ci-check-job.spec.ts` fails until it does), and `check` is never renamed.
  `ios.yml` stays outside CI/CD Pipeline, so dev apply and the deploys never wait on a simulator. It starts on every
  pull request: its `changes` job decides on Linux whether `apps/ios/**`, `libs/api-specs/spec/**` or `ios.yml`
  changed, the macOS jobs skip when none did, and `ios` (always runs) passes then, and otherwise only when every iOS
  job passed (`libs/api-interfaces/src/lib/ios-workflow-gate.spec.ts`). When a pull request from a branch of this
  repository changes the live iOS proof (`apps/ios/MeatGeekLiveUITests/`, `apps/ios/scripts/run-live-proof.sh`,
  its helpers `apps/ios/scripts/api-warm.mjs`, `apps/ios/scripts/sign-in-metrics.mjs` (#936), the Device driver `libs/live-proofs/` (#1015), `ios-live-proof.yml`),
  `ios` also waits for its `live-proof` job, which runs that proof on the branch against dev and
  can take over an hour while it queues; `wait-checks.sh` gives up at 45 minutes (exit 2), so wait again
  (`libs/api-interfaces/src/lib/ios-live-proof-check.spec.ts`; #907). A newer push cancels the older run. A pull
  request that touches those paths waits on both checks: `wait-checks.sh <pr> --check check --check ios` (the agent
  runner's script, which comes from the Kit; an agent run's instructions give its path. The script cannot read branch protection with the runner's token, so without `--check` it waits on
  `check` alone). `mutation.yml`'s `mutation pull request` runs on every pull request and fails when a changed line
  in `apps/api/src`, `apps/web/src`, or a `.go` file of `apps/data-pusher` or `apps/device-controller` has a
  surviving or uncovered mutant with no suppression that gives its reason (#975); a pull request with nothing to
  mutate passes it. It joins the required checks once it has reported green on three pull requests (#975).
  `security-scan`'s `npm audit` and Snyk steps are `continue-on-error`; Snyk
  runs only on push to `main`, so `SNYK_TOKEN` never reaches a pull request run.

### Rules that past mistakes made, and what enforces each

Each row is a mistake agents made here. When a correction repeats a rule that only review enforces, replace review
with a check in the same change.

| Rule                                                                                  | Enforced by                                                                                                            | Broke on                         |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| A staged workflow is installed by its pull request's merge, never left staged         | the Kit's `agent-install-workflows.yml`: installs on the push to `main`; its pull request job fails a stale copy       | #731, #712, #743, #742, #857     |
| A Prometheus alert rule's `for` is `PT1M` or more (Azure rejects less, at apply only) | `tf-static-checks.sh` check 22                                                                                         | #742 (fixed in #753)             |
| A delete or forced replace in Terraform is named and authorised                       | `infra-apply-dev.yml` destroy guard, plus a `needs-owner` issue when it refuses; review rule in CODING_STANDARDS.md    | #720, MG-76                      |
| No unused export; `crypto` only in its owner modules                                  | `nx lint` (knip)                                                                                                       | #754 found 2; #756 added 2       |
| The review agent's own code changes over 40 lines wait for the owner                  | home `agent-review.yml` hold                                                                                           | #739                             |
| Every API timer or trigger, SignalR message and workflow file is named in the model   | `architecture-model` job (`check-complete.mjs`)                                                                        | #756, #296, #252; #867 workflows |
| Every contract operation is named on the API, every client call on its client's edge  | `architecture-model` job (`check-operations.mjs`)                                                                      | #777 (cook routes, client calls) |
| A pull request doing part of an issue never puts a close word before its number       | review (agent.yml reads `Part of`)                                                                                     | #354                             |
| A mutant on a changed line is killed, or suppressed with its reason                   | `mutation.yml`'s `mutation pull request` (`tools/mutation/ci.mjs gate`)                                                | #975 (22% of review findings)    |
| A change to the iOS live proof passes a run on its branch                             | `ios.yml`'s `live-proof` job dispatches it, and the required `ios` fails until it passes (#907); also the merge's push | #889 (failed first run #899)     |

## What a merge to `main` starts

1. `ci.yml` (CI/CD Pipeline) runs on the push.
2. `architecture-site.yml` publishes the LikeC4 model to <https://stevebargelt.github.io/meatgeekv2/>.
3. `infra-apply-dev.yml`, once CI on that push is green: plans against dev state, refuses unauthorized destroys,
   applies to `meatgeek-v2-dev-rg`, then fails on drift.
4. `app-deploy-dev.yml`, after the apply: publishes the API to the dev Function App, then runs `api:acceptance` and
   the live browser proof against it.
5. `app-deploy-prod.yml`, after green CI: deploys the API to prod only when the repository variable
   `PROD_DEPLOY_ENABLED` is `true`. It is not set, so the job skips. With `API_PROMOTION` also `true` it deploys
   instead after each Agent promote run, and only the commit promoted to prod (#917; [CI/CD](docs/development/ci-cd.md)).
6. `web-deploy-prod.yml`, once CI on that push is green: builds `apps/web` on the runner and deploys it to Vercel
   production, <https://meatgeekv2-web.vercel.app>, only when the web build's inputs (`tools/vercel/web-inputs.txt`)
   changed since the commit production serves (`/version.json`); otherwise it skips. Vercel's Git deployments are off
   (`vercel.json`), so nothing else deploys the web and pull requests get no previews. Its secrets live in the
   `vercel-production` environment; see [web deploy](docs/development/ci-cd.md#web-deploy).

Also on a merge that touches `apps/ios/**` or `libs/api-specs/spec/**`: `ios.yml` builds the iOS app and runs every
test target, the stub UI tests included. Nothing waits on it. On a merge that touches the live iOS proof
(`apps/ios/MeatGeekLiveUITests/**`, `apps/ios/scripts/run-live-proof.sh`, `apps/ios/scripts/api-warm.mjs`, `apps/ios/scripts/sign-in-metrics.mjs`,
`libs/live-proofs/**`, `ios-live-proof.yml`): `ios-live-proof.yml`
runs it against dev, never alongside Deploy Dev App's `web-acceptance`; a failure opens or updates its `needs-triage`
issue. On a merge that touches `apps/collector/**`:
`collector.yml` checks and builds the Device's collector and publishes the GitHub release `collector-v<version>`
when that version has none yet.

Not started by a merge: `infra-deploy-prod.yml` (plan only by hand; with the repository variable `INFRA_PROMOTION`,
not set, it applies prod's promoted commit after each Agent promote run, #917), `mutation.yml`'s whole-project run (nightly at
06:47 UTC and on demand; uploads the StrykerJS reports), `ios-live-proof.yml` (daily at 09:17 UTC and on
demand, besides the merge above; on demand it can build a branch: `gh workflow run ios-live-proof.yml --ref main -f
ref=<branch>`), `test-repeat.yml` (nightly at 07:17 UTC on what changed since its last run, every suite on Sundays, and on
demand; a failing suite opens a `needs-triage` issue), `infra-dev-apply-watch.yml` (every 6 hours and on demand; goes
red when a green `main` SHA has been left unapplied to dev for over 2 hours; see [MG-38](docs/infrastructure/mg23-live-acceptance.md#mg-38--a-superseded-skip-behind-a-red-ci-stalls-reconciliation-silently)).

## Agent skills

### Issue tracker

GitHub Issues on `stevebargelt/meatgeekv2`, via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Deeper docs

- Development: [CI/CD](docs/development/ci-cd.md), [local setup](docs/development/local-setup.md),
  [Nx commands](docs/development/nx-commands.md), [live acceptance](docs/development/live-acceptance.md),
  [test repeat](tools/test-repeat/README.md), [no-real-time guard](tools/no-real-time/README.md)
- Architecture: [overview](docs/architecture/system-overview.md), [data flow](docs/architecture/data-flow.md),
  [diagrams](https://stevebargelt.github.io/meatgeekv2/) (from the `.c4` files in [the model](docs/architecture/likec4/README.md)),
  [monorepo](docs/architecture/monorepo-structure.md), [observability](docs/monitoring/observability.md)
- Projects: [iOS app](apps/ios/README.md), [data-pusher](apps/data-pusher/README.md), [API contract](libs/api-specs/README.md)
- Runbooks: [devices](docs/devices/runbook.md), [bootstrap](docs/infrastructure/bootstrap-runbook.md),
  [dev GitOps acceptance](docs/infrastructure/mg23-live-acceptance.md), [Terraform](docs/infrastructure/terraform-setup.md)
