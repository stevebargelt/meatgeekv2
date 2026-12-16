# live-proofs

Shared code for the TypeScript live proofs (the bounded poll and the Device driver): the API acceptance suite (`apps/api/acceptance/`) and the web live
proof (`apps/web-e2e/live/`). Import it as `@meatgeekv2/live-proofs`.

## The bounded poll (#949)

Every wait in those proofs goes through `poll` (it throws at its deadline) or `pollFor` (it returns how the wait
ended, for a wait whose give-up is not a failure). A wait supplies only:

- `look`: one look, sync or async;
- `done`: whether a look's result is the thing awaited;
- `capMs` and `paceMs`;
- optionally `firstLookGraceMs`, `render`, `fail` and `clock`.

The deadline rule is the one #949 sets:

- every look that starts before the deadline runs to completion and is judged;
- no look starts at or after the deadline;
- between looks, the poll waits the pace, cut short to the deadline.

A wait therefore never gives up before its cap, and never overruns it by more than one look. When the cap is a whole
number of paces, the last look is one pace before the cap, and the poll waits out that last pace before it fails.

This differs from the iOS live proof's `LivePoll` (`apps/ios/MeatGeekLiveUITests/LiveDriver.swift`). `LivePoll`
sleeps a full pace and takes one more look after the deadline, and it fails only after a look that started at or
after the deadline. Here, no look starts at the deadline. Neither gives up before its cap, and that is what "cap" means in
every live proof.
`firstLookGraceMs` lets the first look's own duration, up to that much, not count against the cap. Use it for a
cold start. The failure message is `<awaiting>: not done within the <cap> s cap; last saw <last result>`.

The clock is injected; with none passed, the poll uses the real one (`Date.now`, `setTimeout`), which only live runs do. The acceptance suite passes
`pollClock()` from `apps/api/acceptance/lib/clock.ts`, which reads whatever clock is in force, and its self-test
installs a fake one. The web proof's helpers take a `PollClock` argument.

## The Device driver (#948, #952)

How the live proofs drive simdevice, in `src/lib/device/`. The API acceptance suite and the web proof (#953) use it;
the iOS live proof's script moves onto it, through the command-line adapter below, in #954.

- **The process seam** (`spawn.ts`): every child (simdevice, its `claim-code`, the device scripts) starts through
  `spawnProcess`. A test installs its own with `setSpawn`; it is the only place a test substitutes behaviour.
  `runProcess` runs one child with a kill at its time limit; `runSimDevice` reduces a simdevice run to its JSON
  lines and its first and last stderr lines, redacted.
- **Enrolment** (`enrol.ts`): `enrolDevice` runs `simdevice identity init`, hands the certificate path to the
  caller's `enrolCertificate`, then `syncTwin`. `syncTwin` runs `simdevice --twin --count 0 --timeout 6m` (killed
  at 390 s) through the bounded poll until one exits 0, with a 10 s pace and #925's 5-minute cap. Its failure names
  the Device and the last thing simdevice said.
- **The Claim Code** (`claim-code.ts`): `readClaimCode` answers a Claim Code line, `{ state: 'no-claim-yet' }`
  (exit 3), or throws a `ClaimCodeError` carrying simdevice's stderr, redacted, never its stdout.
- **Redaction** (`redact.ts`): `maskClaimCodes` replaces every `XXXX-XXXX-XXXX` Crockford code with `[redacted]`,
  adjacent ones included (#804).
- **A watched run** (`start.ts`, #953): `startSimDevice` starts simdevice through the seam and gives `first` (the
  first Reading sent, its three fields only), `exit` (the exit code, how many Readings were sent, the first and last
  timestamps, and stderr's first and last lines, redacted) and `kill`.
- **The dip** (`dip.ts`, #953): `sendDip` sends Readings at 150 °F (`DIP_SMOKER_F`) stamped from a given time, 500 ms
  apart and sent 200 ms apart, kills the run at its time limit, and reports what was sent; a run that does not exit 0
  throws a `DeviceDriverError` naming the Device, what simdevice said last and how many were sent.
- **The first chart minute after a Claim** (`chart-minute.ts`, #953): the API's rule (`clampWindowToClaim` in
  `apps/api/src/functions/cooks/get-cook-chart.ts`: the first whole minute at or after `claimedAt`), applied to the
  Claim's own time plus 2 s for the proof's clock being behind the API's, never rounded from now (#891).
  `waitForFirstChartMinute` sleeps until it; `assertChartShows` fails when Readings would start before it. The spec
  reads the API's line and fails if the two drift apart.
- **The environment** (`env.ts`): `simDeviceEnv` gives simdevice its base environment without any other Device's
  inputs, plus this Device's `MEATGEEK_*` DPS variables; `claim-code` gets only PATH and HOME. The web proof hands `simDeviceEnv` only PATH and HOME as its base (`pathAndHome`).

- **The steady sender** (`sender.ts`, #966): `startSteadySender` starts `simdevice --count N --interval <ms>ms` and
  returns a handle on simdevice's own process (never a shell wrapper: #935). `sent()` reports the count and the
  first and last Readings' timestamps; `firstReading(cap)` waits for the first; `stop()` sends SIGTERM and resolves
  only after simdevice has exited and its output is closed. A stop that cannot see the exit within `STOP_BOUND_MS`
  (10 s) fails, naming the process and its pid.
- **The burst** (`burst.ts`, #966): `sendBurst` runs `simdevice --count N --smoker F --start T --step <ms>ms` and
  reports what it sent; it fails naming the Device and what simdevice said, or when it reports another count.

Its clock, `DriverClock`, is the poll's plus `after` (a cancellable deadline for a child's kill). The acceptance
suite passes `driverClock()` from `apps/api/acceptance/lib/clock.ts`. The tests (`device.spec.ts`; the steady sender's and
the burst's in `send.spec.ts`) run against a fake simdevice installed at the seam and a fake clock.

```sh
npx nx test live-proofs
npx nx lint live-proofs
```

## The command-line adapter (#966)

`bin/device-driver.cjs` runs the driver from source (through ts-node, a root devDependency) for the iOS live proof's
script (#954), which keeps only simulator and xcodebuild work. One command per operation; every stdout line is one
JSON object with `op`. A failure prints `device-driver: <command>: <why>` (Claim Codes masked) on stderr and exits 1;
a usage error exits 2. Every simdevice it starts gets PATH and HOME only, plus, for a sending run, the Device's
`MEATGEEK_*` variables.

```sh
D="--simdevice $BIN --device-id $ID --state-dir $DIR --id-scope $SCOPE"   # plus --dps-endpoint URL when needed
node libs/live-proofs/bin/device-driver.cjs claim-code $D   # {"op":"claim-code","state":"unclaimed","claimCode":…} or {"state":"no-claim-yet"}
node libs/live-proofs/bin/device-driver.cjs sync-twin $D    # {"op":"sync-twin","deviceId":…,"exitCode":0}
node libs/live-proofs/bin/device-driver.cjs burst $D --count 5 --smoker 150 --step-ms 200 --start 2026-12-16T10:01:02Z
                                                            # {"op":"burst","deviceId":…,"count":5,"first":…,"last":…}
node libs/live-proofs/bin/device-driver.cjs steady $D --interval-ms 2000 --count 900 [--first-reading-cap-ms 60000]
node libs/live-proofs/bin/device-driver.cjs chart-minute --claimed-at 2026-12-16T10:00:41Z
                                                            # waits, then {"op":"chart-minute","waitedMs":…,"firstMinute":"2026-12-16T10:01:00.000Z"}
node libs/live-proofs/bin/device-driver.cjs redact < log    # {"op":"redact","text":…} per line
```

`steady` is long-lived. It prints `{"event":"started","pid":<simdevice's pid>}`, then `{"event":"sending",…}` at the
first Reading. On SIGTERM or SIGINT it stops simdevice and prints `{"event":"stopped",…,"count","first","last"}`, and
exits 0 only once simdevice has exited (a second signal while it waits does not cut that short); exit 1 if that is
not seen within 10 s. A reader that closes its end of stdout stops it the same way, rather than crashing the adapter
with simdevice still sending. If simdevice exits on its own it prints `{"event":"exited","code":…}` and exits 1; with no
Reading by the cap it stops simdevice and exits 1.

`chart-minute` is `waitForFirstChartMinute`: it waits until the first minute the stored chart shows for a Claim that
answered at `--claimed-at` (the caller's clock), and prints that minute; a Claim ahead of the clock exits 1, and a `--claimed-at` that is not RFC 3339 with
its zone (`Z` or `±hh:mm`) exits 2.
`burst --start` is required: the caller picks the stamp, such as `chart-minute`'s `firstMinute`, once that wait is
over (#891); the adapter never picks one.

The end-to-end test (`src/cli/commands.spec.ts`) runs the adapter as its own process against a fake simdevice
(`src/cli/fake-simdevice.cjs`): each command's lines and exit codes, and SIGTERM leaving no simdevice running.
