# Owner checks on the phone: the runner

Some checks after a merge need the owner's eyes: a notification on the lock screen, a screen in the app. They are
items on the **Owner checks** issue (label `owner-checks`), in the sitting **On the phone**. A check that has a
scenario in `tools/owner-checks/scenarios/` is one command. The command does the setup, drives the simulated Device
and a Cook in dev, and asks the owner yes/no questions about what the phone shows.

A check that needs signed-in or device traffic on dev, and no eyes, goes in the `api:acceptance` suite
([live acceptance](live-acceptance.md)) and prints a PASS line.

The scenarios (`tools/owner-checks/scenarios/index.mjs`):

| Id       | Sitting  | What the owner looks at                                                                                                                                                              |
| -------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `823.5`  | `phone`  | A Cook's Lock-screen Activity appears, updates with Readings, and reads "Cook ended" right after Stop                                                                                |
| `1009.3` | `device` | The Pi's OLED and LCD switch to °C when the runner sets the owner's real Device to `celsius`; the runner then puts the Device's own unit back ([below](#a-check-on-the-real-device)) |

## Running a check

From the repository root on the Mac (an up-to-date `main`), with the MeatGeek app on the iPhone signed in and
notifications allowed:

```sh
tools/owner-checks/run 823.5          # one check
tools/owner-checks/run --sitting phone   # every open phone check that has a scenario, in a row
tools/owner-checks/run 1009.3         # a check on the real Pi: stand where you can see its displays
tools/owner-checks/run --sitting device  # every open check on the real Pi that has a scenario
```

It needs Node (as for the rest of the repository), `az`, `gh`, Go and `python3`. When one is missing, or `az` or
`gh` is not signed in, it stops and prints the exact fix (`brew install go`, `az login`, …). Run the command again
after the fix.

### What it does

1. **Setup, idempotent.** A second run does only what is missing.
   - Checks the tools and the sign-ins, and installs `az`'s `azure-iot` extension when it is missing.
   - Reads the DPS ID scope from `meatgeek-v2-dev-rg`. When it finds none, `az` is on the wrong subscription and
     the runner prints the `az account set` line.
   - Builds `apps/data-pusher/dist/simdevice` when any Go source of data-pusher is newer than the binary.
   - Runs `simdevice identity init` for the simulated Device `owner-sim-1`. It creates the key in
     `~/.meatgeek/owner-sim-1` only when there is none, and always writes that key's certificate to
     `~/.meatgeek/owner-sim-1.pem`. Then it runs `enrol-device.sh`, which prints `unchanged` when the enrolment is
     already there.
   - Claims `owner-sim-1` for the signed-in owner when `GET /devices/owner-sim-1` says it is not theirs. It gets
     the code from `simdevice claim-code` and sends it to `POST /devices/claim` with the name `Sim smoker`. Only
     when the API refuses does it print the one web link to claim it, and then it waits for Enter. When
     `claim-code` has no code (the Device is claimed by another account), it stops and says so.
   - Stops every Cook running on `owner-sim-1`.
2. **The scenario.** Starts the check's Cook through the dev API, not the phone. Then it runs simdevice with the
   readings the check needs, and checks that each run's twin carries that Cook.
3. **Questions.** Each thing to look at is one question, `[y/n/?]`. `?` prints again what to look for. A question
   with no answer for 10 minutes stops the check, and nothing is recorded.
4. **Cleanup, always.** It stops every Cook on the Device after the last step, after a `n`, after an error and
   after Ctrl-C. Ctrl-C also stops a running simdevice; during setup, it stops the run before any Cook starts.
   When a Cook still won't stop after 3 tries, the runner prints the web page to stop it on, still records the
   answers, and exits 1.
5. **Record.** It records the result through `.github/agent-runner/owner-checks.py`:
   - All `y`: `set <id> done --note "owner-checks runner: y,y at <time> UTC"`, which ticks the check on the issue.
   - A `n`: it files a `ready-for-agent` bug with the step, the expected text and the answer. Then it runs
     `set <id> failed --note "#<bug>"`.

The API calls are made as the owner with a token from `az account get-access-token --scope <apiScope>`. Both
`apiScope` and the API's URL come from `apps/web/public/config.json`. `MEATGEEK_API_BASE_URL` overrides the URL.

### A check on the real Device

A scenario with `device: 'pi'` (`1009.3`) looks at the owner's real Pi, not the simulated Device, and has no Cook:

1. **Setup** checks only `az`, `gh` and `python3`, and the `az` and `gh` sign-ins: no Go, no simdevice, no DPS.
2. **The Device** is the one Device of the owner's that `GET /devices` lists besides `owner-sim-1`. With several,
   the runner lists them and asks which one is the Pi; with none, it stops and says to onboard and claim the Pi
   (`apps/data-pusher/deploy/onboard-pi.sh`).
3. **A `unit` step** reads the Device's unit (`GET /devices/{id}`; none stored counts as `fahrenheit`), then sends
   `PATCH /devices/{id}` with `{"configuration":{"temperatureUnit":"celsius"}}`. The API writes it to the twin, and
   the data-pusher tells the controller within seconds.
4. **Questions**, as above.
5. **Cleanup, always**: after a `y`, a `n`, an error, a question left unanswered and Ctrl-C, it PATCHes the unit it
   read back. When that fails 3 times, it prints the `verify.sh api PATCH` line that sets it by hand, still records
   the answer, and exits 1. Run that line before running the check again: a rerun would read `celsius` and put
   that back. A Device that had no unit stored is put back on `fahrenheit`, stored (the API cannot unset a unit).

## Adding a scenario

A scenario is one file, `tools/owner-checks/scenarios/<id>.mjs`, plus its line in `scenarios/index.mjs`. Copy the runner's worked example,
`tools/owner-checks/test/example-scenario.mjs` (once check 293.7, which the live acceptance suite now proves):

```js
export default {
  id: '<id>', // the check's id on the Owner checks issue, e.g. '823.5'
  title: 'Smoker Ready sends …', // its first line there
  cook: { name: 'Ready test', smokerTarget: 225 }, // the StartCookRequest, without id and deviceId
  steps: [
    { say: 'Lock your iPhone …' }, // tells the owner to do something, waits for Enter
    { sim: { count: 3, interval: '10s' }, why: '…' }, // simdevice --twin --count 3 --interval 10s
    { sim: { count: 2, smoker: 150 }, why: 'lid lifted' }, // … --smoker 150
    { waitSeconds: 120, why: '…' }, // a wait
    { stop: true, why: '…' }, // POST /cooks/{cookId}/stop on the check's Cook, so a question can follow
    { ask: 'Do you see …?', look: 'Exactly what to look for …', timeoutMinutes: 10 },
  ],
};
```

- `cook` takes any field of `StartCookRequest` (`libs/api-specs/spec/components/schemas/cook.yaml`): `cuts` with
  their Milestones, `notes`. The runner adds `id` and `deviceId`.
- Each step has exactly one of `say`, `sim`, `waitSeconds`, `stop` or `ask`. `sim.interval` defaults to `10s`.
- A check on the real Pi has `device: 'pi'` and no `cook` (see `scenarios/1009.3.mjs`). Its steps are `say`,
  `waitSeconds`, `ask` and `unit: 'celsius' | 'fahrenheit'`; `sim` and `stop` need the simulated Device's Cook.
- Write every question so that **yes means the check passed**. Turn "did anything else arrive?" into "is it still
  the only one?". `look` is shown on `?`, and a `n` puts `look` in the bug as the expected text. So say there what
  the phone shows, word for word.
- Steps that only an owner can do on the phone (tap Acknowledge, change a target in the app) are `say` steps.
- The tests in `tools/owner-checks/test/` check every scenario's shape. Run them with
  `node tools/owner-checks/run-tests.mjs` (CI's `no-real-time-guard` job runs them too). A scenario with new logic
  gets a test there against the fakes in `test/fakes.mjs`.
- Once the scenario is merged, rewrite the check's text on the Owner checks issue to the one command:
  `python3 .github/agent-runner/owner-checks.py text <id> --text $'<first line>\n**Run:** tools/owner-checks/run <id>'`.
