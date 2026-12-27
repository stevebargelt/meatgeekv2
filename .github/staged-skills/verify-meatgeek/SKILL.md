---
name: verify-meatgeek
description: Drive the MeatGeek web app (apps/web, real Chromium) or iOS app (apps/ios, an iPhone simulator) against the live dev API, SignalR and Cosmos, signed in as your az user (or, in a pipeline agent run, as the run's own agent identity), and capture screenshots, accessibility trees and API logs as proof. Use to prove a web, iOS or API change works for a User, to reproduce a bug a User would see, or to check the deployed web app; not for unit, stubbed UI or offline e2e tests (`npx nx e2e web-e2e`, the MeatGeek test plan).
---

# Verify MeatGeek

The real app, driven the way a User drives it: this checkout's web build, served on
`http://localhost:4200`, talking to the **dev** Function App, SignalR and Cosmos. The only
thing not real is Microsoft's sign-in page: `scripts/web.mjs` answers
`login.microsoftonline.com` itself and hands the app your real `az` access token for the
API, so no password or MFA is needed. Everything after sign-in is the real backend, as
the account `az` is signed in as.

Helpers (run from the repository root):

- `scripts/verify.sh` — `run-dir`, `launch`, `doctor`, `api METHOD PATH [JSON]`, `stop`
- `scripts/web.mjs <journey.mjs> [--base URL] [--headed]` — sign in, run a journey, keep evidence
- `journeys/*.mjs` — one per proven feature; copy one to start a new journey
- `scripts/cook.mjs` — `await stopCook(api, cookId, step)` for a journey's cleanup stop: retries
  while the API answers 503 `DEVICE_TWIN_UPDATE_FAILED`, and says so if the twin is left stale

`S=.claude/skills/verify-meatgeek` below.

## What is real, and what you must not touch

- **Data is real dev data owned by the signed-in caller**: the `az` user on the owner's
  machine, the agent identity in a pipeline agent run (see the last section). Read-only
  journeys are always safe.
- **The owner's own Device `meatgeek-proto-1` is a real Pi.** Never start or stop a Cook on
  it, rename it, or release it: a Cook changes its twin and can push Notifications to the
  owner's phone. A mutating journey uses the disposable Verification Device that
  `scripts/device.sh` names (`features/README.md` → _Verification Device_), or reports the
  precondition unmet. `device.sh` only ever names `meatgeek-dev-verify` or
  `meatgeek-dev-agent-verify`.
- Port 4200 and 3000 are the only localhost origins the dev API's CORS allows
  (`apps/infrastructure/environments/dev.tfvars`). This skill uses 4200, one instance at a
  time. `launch` refuses when 4200 is taken; never drive a server you did not start.

## Launch

```bash
eval "$($S/scripts/verify.sh run-dir)"   # exports VERIFY_RUN_DIR and VERIFY_EVIDENCE_DIR
$S/scripts/verify.sh launch              # nx build web (GITHUB_SHA=HEAD), then vite preview on :4200
```

Ready when it prints `ready: http://localhost:4200 serves <HEAD sha>`: the server answers
`/version.json` with this checkout's commit. Needs `corepack npm ci` once in the checkout,
and `make -C apps/data-pusher build` once for every journey that runs simdevice.
Uncommitted changes in `apps/web` are built too (it warns); `version.json` still names HEAD.

To check the **deployed** web app instead (Vercel, built from `main`), skip `launch` and pass
`--base https://meatgeekv2-web.vercel.app` to `web.mjs`; its `/version.json` names the commit.

A pull request's Vercel preview (`agent-vercel-preview.yml`) cannot drive any journey: the dev
API's CORS allows only :4200, :3000, production and the staging host, never a preview origin
(`apps/infrastructure/environments/dev.tfvars`). `web.mjs` under `with-vercel-bypass` opens the
preview and signs in, but every API call is blocked (`console-errors.log`: `blocked by CORS
policy`; the page shows `Failed to fetch`). Seen on dev 2026-12-27. Prove a web change on this
checkout's build on :4200, as above.

## Doctor

```bash
$S/scripts/verify.sh doctor
```

Read-only. Passes when `az` is signed in to the dev tenant, `GET /devices` answers 200 with
your token, and whatever listens on :4200 was started by this run and serves HEAD's build.
Run it first, and again whenever anything looks off. `FAIL az …` → `az login --tenant
7466b411-ac2e-49a0-b5d5-b1e866d26bac`.

## Drive

```bash
node $S/scripts/web.mjs $S/journeys/cook-history.mjs          # headless
node $S/scripts/web.mjs $S/journeys/cook-history.mjs --headed # watch it
$S/scripts/verify.sh api GET /devices                         # the same API, as the same user
```

`web.mjs` opens the app, clicks **Sign in**, waits for your name in the banner, then calls
the journey's default export with `{ page, shot, step, api, user, evidenceDir, base, config }`:

- `page` — a Playwright page; use `getByRole`/`getByLabel`/`getByTestId` with the names in
  `features/*.md`, and `expect` from `@playwright/test` (it waits on the event; no sleeps).
- `shot(name)` — full-page screenshot plus ARIA snapshot into the evidence dir.
- `step(text)` — a line in `steps.log`.
- `api(method, path, body)` — the dev API as the same user, for setup and for a second,
  read-only view of what the UI changed.

Exit 0 and `RESULT PASS`, or exit 1, `RESULT FAIL <first line>` and a `failure` shot.
The feature map, `features/README.md`, lists each feature, its entry points and its proof.

## Evidence

Everything lands in `$VERIFY_EVIDENCE_DIR` (`dist/.verify/<run>/evidence/`, git-ignored),
one folder per journey (`claim-device/`, `start-stop-cook/`, `ios-<journey>/`, …), so
several journeys in one run keep all their evidence: `NN-<name>.png` and
`NN-<name>.aria.yml` per `shot`, `steps.log`, `api-calls.log` (every call the page made to
the API: method, status, path) and `console-errors.log`. `api.log` from `verify.sh api` sits
at the top of the evidence dir. Driving a journey again in the same run moves the earlier
attempt's folder to `<journey>.<UTC time>/` first, so a failure's evidence survives the retry.
No token, password or claim code is written.

A proof:

- drives the real User path (nav links, forms, buttons), never an internal setter, a
  test-only route or a direct API write standing in for a click;
- shoots the action and the resulting state, not only the last screen;
- checks the side effect a second way: after a UI change, `api('GET', …)` (or
  `verify.sh api GET …`) shows the stored value; for a Device, `simdevice --twin` shows the
  desired properties it received;
- cites the run dir, the feature id and the entry point it used.

## Cleanup

```bash
$S/scripts/verify.sh stop
```

Stops only the server whose pid this run recorded; the evidence stays in
`$VERIFY_EVIDENCE_DIR`. A journey that started a Cook stops it (and says so in
`steps.log`); one that claimed the verification Device releases it only if the journey
claimed it. Never `pkill node`/`vite`: other servers on this machine are not yours.

## iOS

The same idea for `apps/ios`: this checkout's **Debug** build in a simulator this run
creates, against dev, driven by XCUITest (`MeatGeekLiveUITests/VerifyUITests.swift`, only
in the `Verify` test plan). Sign-in is substituted differently: the app's Debug-only
`InjectedTokenProvider` takes your `az` API token from `MEATGEEK_VERIFY_ACCESS_TOKEN`, so
the app starts signed in and no Microsoft page is shown. Release builds do not contain it.
Everything after that is the real API, SignalR and Cosmos.

Needs a Mac with Xcode 26 and an iPhone 17 simulator runtime. One iOS run at a time
(`dist/.verify/ios.lock`); the build cache `dist/.verify/ios-derived-data` is shared.

```bash
eval "$($S/scripts/verify.sh run-dir)"
$S/scripts/ios.sh launch                 # create + boot this run's simulator, build app + tests (Debug)
$S/scripts/ios.sh doctor                 # Xcode, az/token/API (not :4200), this run's simulator, build
$S/scripts/ios.sh drive cook-history     # read-only: Cooks tab -> newest completed Cook -> Completed
$S/scripts/ios.sh drive start-stop       # Verification Device: start, pushed Reading, stop (simdevice env)
$S/scripts/ios.sh drive cuts-milestones  # Verification Device: open Cook screen follows cook_changed, no reload (#737)
$S/scripts/ios.sh stop                   # delete this run's simulator (recorded udid only)
```

- `launch` prints `ready: Debug build of <sha>` (and says when `apps/ios` has uncommitted
  changes, which are built too). The first build takes minutes; later ones are incremental.
- `drive` prints the test's `PASS`/`FAIL` step lines, then `RESULT PASS|FAIL|SKIP`.
  `start-stop` reads the claim code from simdevice (claims the Device only if it is
  unclaimed), runs simdevice `--twin` in the background for the Readings, and stops any
  Cook it started if a step fails. The Device stays claimed.
- `cuts-milestones` needs the Device already claimed (run `start-stop` once). It starts a
  Cook through the API with a Milestone at 140 °F on Food Port 1 and paces the test by its
  step lines: Readings only once the open screen shows the Milestone Pending, the acknowledge
  (through the API, as another phone would) only once it shows Reached and the last Reading
  has landed, so only `cook_changed` can show it Acknowledged. It stops the Cook whatever
  happens; `runner.log` in the evidence says what it did.
- Evidence: `$VERIFY_EVIDENCE_DIR/ios-<journey>/` with `N-<name>.png`, `N-<name>.tree.txt`
  (the accessibility tree), `steps.log`, `simdevice.log` and `xcodebuild.log` (claim codes masked); the `.xcresult`
  stays in `$VERIFY_RUN_DIR/state/`. A second drive of a journey keeps the first's folder as
  `ios-<journey>.<UTC time>/`. `drive` deletes its evidence and fails if a token turns up in it.
- A new journey: a `test…` method in `VerifyUITests` (reuse `Proof`'s steps and the
  `LiveProofUITests.ID` accessibility ids, take `Self.shot(app, name)`), and a `drive`
  case in `ios.sh` that passes its inputs as `TEST_RUNNER_MEATGEEK_VERIFY_*`.
- Never `xcrun simctl delete all` or erase a simulator you did not create: `stop` deletes
  only the udid in `$VERIFY_RUN_DIR/state/simulator.udid`.

## In a pipeline agent run

An agent run (the agent runner's `agent.yml` and its siblings) has no `az` user. The run's
"Agent verify identity" step provides instead:

- `VERIFY_TOKEN_COMMAND`: prints a fresh app-only token for the dev API, as the zero-role
  identity `meatgeek-v2-dev-agent-verify`. `verify.sh token`, `web.mjs` and `ios.sh` use it and
  never call `az`. Never print its output, write it to a file, or paste it anywhere.
  (`VERIFY_ACCESS_TOKEN`, a token itself, works the same way for a local test.)
- `AGENT_VERIFY_KIT_DIR`: the kit unpacked from the repository secret `AGENT_VERIFY_KIT`:
  `device.env` (`VERIFY_DEVICE_ID=meatgeek-dev-agent-verify` and `MEATGEEK_DPS_ID_SCOPE=<scope>`)
  and `state/`, that Device's simdevice state dir with its key. `scripts/device.sh` reads it.

What differs from the owner's machine:

- The account is the agent identity's own and starts empty. The web app signs in as
  **Verify agent**, and the iOS Debug app does the same. On a fresh account run
  `journeys/claim-device.mjs` first; a mutating journey needs the Device claimed.
- `verify.sh doctor` reports `ok   token from VERIFY_TOKEN_COMMAND (app-only <appid>)` instead
  of the `az` line.
- Evidence goes in the pull request. `web.mjs` and `ios.sh` fail the run and delete the
  evidence if any file in it holds a token.

Doctor without the run (any machine), with a stand-in token:

```bash
VERIFY_ACCESS_TOKEN=<a token> .claude/skills/verify-meatgeek/scripts/verify.sh doctor
```

The owner builds the kit once, after enrolling the agent's Device the way
`features/README.md` enrols `meatgeek-dev-verify` (with `D=meatgeek-dev-agent-verify`):

```bash
K=$(mktemp -d); D=meatgeek-dev-agent-verify
cp -R "$HOME/.meatgeek-verify/$D" "$K/state"
printf 'VERIFY_DEVICE_ID=%s\nMEATGEEK_DPS_ID_SCOPE=%s\n' "$D" \
  "$(az iot dps list -g meatgeek-v2-dev-rg --query '[0].properties.idScope' -o tsv)" > "$K/device.env"
tar -czf - -C "$K" . | base64 | gh secret set AGENT_VERIFY_KIT --repo stevebargelt/meatgeekv2
rm -rf "$K"
```
