// run-live-proof.sh: what is left in bash once the Device driver drives
// simdevice (#954). The script runs against a stand-in driver (the stand-in
// `node`, when its first argument is the driver's device-driver.cjs) and
// stand-in plutil, xcrun and xcodebuild. The driver's own behaviour (the twin
// sync, the Claim Code, redaction, the steady sender's stop, the chart minute,
// the burst) is proven in libs/live-proofs; here only how the script calls
// the driver, reads its JSON lines, and answers the test.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'run-live-proof.sh');
const CLAIM_CODE = 'ABCD-EFGH-JKMN';
const DRIVER_ERROR = 'device-driver: sync-twin: simdevice --twin exited 1: connect: not authorized';

const roots = [];
after(() => roots.forEach(root => rmSync(root, { recursive: true, force: true })));

function executable(path, body) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

const API_BASE_URL = 'https://api.example.test/api';
const WARM_PASS = 'PASS 0. api warm after 7 s (GET /health/cosmos answered 401)';
const WARM_FAIL = 'FAIL 0. the API did not answer within 3 min (GET /health/cosmos: no answer)';
const FIRST_MINUTE = '2026-12-11T06:31:00.000Z';
const BACKGROUNDED = '2026-12-11T06:29:50Z';

/**
 * The stand-in driver's answer to each command (a sh snippet; `$root` is the
 * run's directory). `steady` sends one Reading, then runs until SIGTERM, when
 * it writes its `stopped` line and records the stop in steady-stops.txt.
 */
const DRIVER = {
  'sync-twin': `echo '{"op":"sync-twin","deviceId":"ios-device","exitCode":0}'`,
  'claim-code': `echo '{"op":"claim-code","deviceId":"ios-device","state":"claimed"}'`,
  steady: [
    `trap 'kill $t; echo "{\\"op\\":\\"steady\\",\\"event\\":\\"stopped\\",\\"count\\":3}"; echo stopped >> "$root/steady-stops.txt"; exit 0' TERM`,
    `echo '{"op":"steady","event":"started","pid":1}'`,
    `echo '{"op":"steady","event":"sending","count":1}'`,
    'tail -f /dev/null & t=$!',
    'wait $t',
  ].join('\n'),
  'chart-minute': `echo '{"op":"chart-minute","waitedMs":12000,"firstMinute":"${FIRST_MINUTE}"}'`,
  // One device id holds one IoT Hub connection: a burst sent while the
  // steady sender still runs fails, as it would against the hub.
  burst: `[ -e "$root/steady-stops.txt" ] || { echo 'device-driver: burst: the steady sender is still running' >&2; exit 1; }; echo '{"op":"burst","deviceId":"ios-device","count":5,"first":"${FIRST_MINUTE}","last":"2026-12-11T06:31:00.800Z"}'`,
  redact: `while IFS= read -r l; do printf '{"op":"redact","text":"%s"}\\n' "$(printf '%s' "$l" | sed 's/${CLAIM_CODE}/[redacted]/g')"; done`,
};

/**
 * Writes the stand-ins into `root/bin`. node stands for the driver (records
 * each command and its environment in driver-calls.txt and driver-env.txt,
 * then runs `driver[command]`) and for api-warm.mjs (#932: records its
 * arguments in node-calls.txt and passes; with `warmExit` 1 it prints
 * api-warm's FAIL 0 line and exits 1, and with 2 it exits 2 as api-warm does
 * on a URL it refuses). `container`, when given, is what `simctl
 * get_app_container` answers. `plist` false: the built app has no API URL.
 * `shutdownFails`: `simctl shutdown` fails, as it does on a simulator that
 * is already shut down; `eraseFails`: `simctl erase` fails (#992);
 * `rebootFails`: `simctl bootstatus` fails once an erase was called. Each xcrun call is recorded in
 * xcrun-calls.txt (runRetry's xcodebuild adds its test runs there too).
 */
function standIns(
  root,
  {
    driver = {},
    warmExit = 0,
    container,
    plist = true,
    shutdownFails = false,
    eraseFails = false,
    rebootFails = false,
  } = {}
) {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  const commands = { ...DRIVER, ...driver };
  writeFileSync(
    join(root, 'driver.sh'),
    [
      `root='${root}'`,
      'cmd=$1',
      'echo "$*" >> "$root/driver-calls.txt"',
      'env >> "$root/driver-env.txt"',
      'case "$cmd" in',
      ...Object.entries(commands).map(([name, body]) => `  ${name})\n${body}\n  ;;`),
      'esac',
    ].join('\n')
  );
  const warm = {
    0: `echo '${WARM_PASS}'`,
    1: `echo '${WARM_FAIL}'; exit 1`,
    2: `echo 'api-warm: the API base URL must be an http(s) URL' >&2; exit 2`,
  }[warmExit];
  executable(
    join(bin, 'node'),
    [
      'case "$1" in',
      `  */libs/live-proofs/bin/device-driver.cjs) shift; exec /bin/sh '${join(root, 'driver.sh')}' "$@" ;;`,
      `  *) echo "$*" >> '${join(root, 'node-calls.txt')}'; ${warm} ;;`,
      'esac',
    ].join('\n')
  );
  executable(
    join(bin, 'plutil'),
    plist
      ? `case "$*" in *MeatGeekAPIBaseURL*) echo '${API_BASE_URL}' ;; *) exit 1 ;; esac`
      : 'exit 1'
  );
  executable(
    join(bin, 'xcrun'),
    [
      `echo "$*" >> '${join(root, 'xcrun-calls.txt')}'`,
      'case "$*" in',
      '  *show-sdk-version*) echo 26.0 ;;',
      '  *"list runtimes"*) echo \'{"runtimes":[{"platform":"iOS","isAvailable":true,"version":"26.0","identifier":"rt"}]}\' ;;',
      '  *create*) echo SIM-UDID ;;',
      shutdownFails
        ? '  *shutdown*) echo "Unable to shutdown device in current state: Shutdown" >&2; exit 149 ;;'
        : '',
      eraseFails ? '  *erase*) echo "erase failed" >&2; exit 1 ;;' : '',
      rebootFails
        ? `  *bootstatus*) if grep -q '^simctl erase' '${join(root, 'xcrun-calls.txt')}'; then echo "boot failed" >&2; exit 1; fi ;;`
        : '',
      container
        ? `  *get_app_container*) echo '${container}' ;;`
        : '  *get_app_container*) exit 1 ;;',
      'esac',
    ].join('\n')
  );
  executable(join(bin, 'simdevice'), 'echo "the script ran simdevice itself" >&2; exit 99');
  return bin;
}

/** A fresh root for one run. */
function newRoot(prefix = 'run-live-proof-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  mkdirSync(join(root, 'state'));
  return root;
}

/** A request log in a stand-in app container under `root`. */
function requestContainer(root, log) {
  const container = join(root, 'container');
  mkdirSync(join(container, 'Library', 'Caches'), { recursive: true });
  writeFileSync(join(container, 'Library', 'Caches', 'meatgeek-requests.log'), log);
  return container;
}

/**
 * The script's environment with the stand-ins in `bin` first on PATH, and
 * the built app's Info.plist where xcodebuild would put it.
 */
function run(root, bin) {
  const app = join(root, 'dd', 'Build', 'Products', 'Debug-iphonesimulator', 'MeatGeek.app');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, 'Info.plist'), '');
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: root,
    TMPDIR: root,
    ACCEPTANCE_USER_UPN: 'user@example.com',
    ACCEPTANCE_USER_PASSWORD: 'password',
    ACCEPTANCE_USER_TOTP_SECRET: 'secret',
    ACCEPTANCE_IOS_DEVICE_ID: 'ios-device',
    ACCEPTANCE_IOS_STATE_DIR: join(root, 'state'),
    ACCEPTANCE_DPS_ID_SCOPE: 'scope',
    ACCEPTANCE_SIMDEVICE_BIN: join(bin, 'simdevice'),
    ACCEPTANCE_RUN_ID: 'run',
    IOS_LIVE_RESULT_BUNDLE: join(root, 'proof.xcresult'),
    IOS_LIVE_DERIVED_DATA: join(root, 'dd'),
  };
  const result = spawnSync('/bin/bash', [SCRIPT], { env, encoding: 'utf8', cwd: root });
  const read = name => {
    const path = join(root, name);
    return existsSync(path) ? readFileSync(path, 'utf8') : '';
  };
  return {
    root,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: result.stdout + result.stderr,
    driverCalls: read('driver-calls.txt').trim().split('\n').filter(Boolean),
    driverEnv: read('driver-env.txt'),
    nodeCalls: read('node-calls.txt').trim().split('\n').filter(Boolean),
    read,
  };
}

/**
 * One run. The stand-in xcodebuild's test-without-building records the
 * claim code it was handed, then runs `testBody(root)` (a sh snippet) and
 * passes. `fifo` names a fifo to make in the root first.
 */
function runProof({ driver, warmExit, plist, requestLog, testBody, fifo } = {}) {
  const root = newRoot();
  if (fifo) spawnSync('mkfifo', [join(root, fifo)]);
  const container = requestLog === undefined ? undefined : requestContainer(root, requestLog);
  const bin = standIns(root, { driver, warmExit, plist, container });
  executable(
    join(bin, 'xcodebuild'),
    [
      'case "$1" in',
      '  test-without-building)',
      `    echo "$TEST_RUNNER_MEATGEEK_LIVE_CLAIM_CODE" > '${join(root, 'claim-code.txt')}'`,
      testBody ? testBody(root) : '    exit 0',
      '    ;;',
      'esac',
      'exit 0',
    ].join('\n')
  );
  return run(root, bin);
}

const DEVICE_OPTIONS = `--simdevice BIN --device-id ios-device --state-dir STATE --id-scope scope`;

describe('run-live-proof.sh: the Device driver drives simdevice (#954)', () => {
  it('syncs the twin, reads the claim code and starts the steady sender through the driver, never simdevice itself', () => {
    const { status, output, driverCalls, root } = runProof();
    assert.equal(status, 0, output);
    const calls = driverCalls.map(call =>
      call
        .replaceAll(join(root, 'bin', 'simdevice'), 'BIN')
        .replaceAll(join(root, 'state'), 'STATE')
    );
    assert.deepEqual(calls, [
      `sync-twin ${DEVICE_OPTIONS}`,
      `claim-code ${DEVICE_OPTIONS}`,
      `steady ${DEVICE_OPTIONS} --interval-ms 2000 --count 1650 --first-reading-cap-ms 60000`,
    ]);
    assert.doesNotMatch(output, /the script ran simdevice itself/);
    assert.match(output, /^run-live-proof: simdevice: stopped; it sent 3 readings as ios-device$/m);
  });

  it('hands the driver PATH and HOME only: no acceptance secret reaches it', () => {
    const { driverEnv } = runProof();
    assert.notEqual(driverEnv, '');
    assert.doesNotMatch(driverEnv, /ACCEPTANCE_|TEST_RUNNER_|password|secret/);
  });

  it('claimed: hands the test `already-claimed`', () => {
    const { read } = runProof();
    assert.equal(read('claim-code.txt').trim(), 'already-claimed');
  });

  it('unclaimed: hands the test the code the driver read', () => {
    const { output, read } = runProof({
      driver: {
        'claim-code': `echo '{"op":"claim-code","deviceId":"ios-device","state":"unclaimed","claimCode":"${CLAIM_CODE}"}'`,
      },
    });
    assert.equal(read('claim-code.txt').trim(), CLAIM_CODE);
    assert.ok(!output.includes(CLAIM_CODE), output);
  });

  it('no claim code yet: a setup failure (2) that says so', () => {
    const { status, stderr } = runProof({
      driver: { 'claim-code': `echo '{"op":"claim-code","state":"no-claim-yet"}'` },
    });
    assert.equal(status, 2, stderr);
    assert.match(stderr, /has minted no claim code, even after a twin sync$/m);
  });

  for (const [command, message] of [
    ['sync-twin', "the driver could not sync ios-device's twin"],
    ['claim-code', "the driver could not read ios-device's claim code"],
    ['steady', 'the steady sender exited 1 before sending a reading'],
  ]) {
    it(`${command} fails: a setup failure (2) naming the step, with the driver's line as a run-live-proof line`, () => {
      const { status, stderr } = runProof({
        driver: { [command]: `echo '${DRIVER_ERROR}' >&2; exit 1` },
      });
      assert.equal(status, 2, stderr);
      assert.match(stderr, new RegExp(`^run-live-proof: ${message}:$`, 'm'));
      assert.ok(stderr.includes(`run-live-proof:   ${DRIVER_ERROR}`), stderr);
    });
  }

  it('a sender that exits during the test: the note names its count and its line', () => {
    const { status, stdout } = runProof({
      driver: {
        // Sends, then exits 1 once the test has started.
        steady: [
          'echo $$ > "$root/steady.pid"',
          `echo '{"op":"steady","event":"sending","count":1}'`,
          'read _ < "$root/test-started"',
          `echo '{"op":"steady","event":"exited","count":2}'`,
          `echo '${DRIVER_ERROR}' >&2; exit 1`,
        ].join('\n'),
      },
      // The test returns once the sender is gone (the script reaps it).
      testBody: root =>
        [
          `    echo go > '${root}/test-started'`,
          `    while kill -0 "$(cat '${root}/steady.pid')" 2>/dev/null; do :; done`,
        ].join('\n'),
      fifo: 'test-started',
    });
    assert.equal(status, 0, stdout);
    assert.match(
      stdout,
      /^run-live-proof: the steady sender exited 1 during the test, after 2 readings; its stderr:$/m
    );
    assert.ok(stdout.includes(`run-live-proof:   ${DRIVER_ERROR}`), stdout);
  });
});

/**
 * #879: the background step. The stand-in xcodebuild plays the test: it
 * writes `backgrounded` (holding BACKGROUNDED) in the handshake directory,
 * waits for `sent` or `failed`, and records the answer and whether the steady
 * sender had been stopped by then.
 */
function runBurst(driver = {}) {
  const root = newRoot();
  const answer = join(root, 'answer.txt');
  const bin = standIns(root, { driver });
  executable(
    join(bin, 'xcodebuild'),
    [
      'case "$1" in',
      '  test-without-building)',
      '    d="$TEST_RUNNER_MEATGEEK_LIVE_HANDSHAKE_DIR"',
      '    [ -d "$d" ] || exit 3',
      `    echo '${BACKGROUNDED}' > "$d/backgrounded"`,
      '    while [ ! -e "$d/sent" ] && [ ! -e "$d/failed" ]; do :; done',
      `    for f in sent failed; do [ ! -e "$d/$f" ] || printf '%s: %s' "$f" "$(cat "$d/$f")" > '${answer}'; done`,
      `    [ -e '${join(root, 'steady-stops.txt')}' ] && echo stopped >> '${answer}' ;;`,
      'esac',
      'exit 0',
    ].join('\n')
  );
  const result = run(root, bin);
  return { ...result, answer: result.read('answer.txt') };
}

describe('run-live-proof.sh: the burst while the app is in the background (#879, #953)', () => {
  it("waits past the first chart minute of the test's backgrounded time, stops the sender, then bursts from that minute and answers sent", () => {
    const { status, output, driverCalls, answer } = runBurst();
    assert.equal(status, 0, output);
    const after = driverCalls.slice(3).map(call => call.split(' --simdevice ')[0]);
    assert.deepEqual(after, [`chart-minute --claimed-at ${BACKGROUNDED}`, 'burst']);
    const burst = driverCalls[4];
    assert.match(burst, / --count 5 --smoker 150 --step-ms 200 --start 2026-12-11T06:31:00\.000Z$/);
    // The sender had stopped (SIGTERM, its stop confirmed) before the answer.
    assert.equal(
      answer,
      `sent: 5 readings from ${FIRST_MINUTE} to 2026-12-11T06:31:00.800Zstopped\n`,
      output
    );
    assert.match(output, /^run-live-proof: burst: waited 12 s, to 2026-12-11T06:31:00\.000Z/m);
    assert.match(output, /no more readings this run \(#881\)$/m);
  });

  for (const [command, why] of [
    ['chart-minute', "the wait past the claim's minute failed"],
    ['burst', 'the driver could not send the burst'],
  ]) {
    it(`${command} fails: answers failed and prints the driver's line`, () => {
      const { output, answer } = runBurst({
        [command]: `echo 'device-driver: ${command}: boom' >&2; exit 1`,
      });
      assert.ok(answer.startsWith(`failed: ${why} (its stderr is in the runner log)`), answer);
      assert.match(output, new RegExp(`^run-live-proof: burst: ${why}; its stderr:$`, 'm'));
      assert.ok(output.includes(`run-live-proof:   device-driver: ${command}: boom`), output);
    });
  }

  it('a chart-minute line without firstMinute or a whole waitedMs: answers failed and sends no burst', () => {
    for (const line of [
      '{"op":"chart-minute"}',
      `{"op":"chart-minute","waitedMs":1.5,"firstMinute":"${FIRST_MINUTE}"}`,
    ]) {
      const { output, answer, driverCalls } = runBurst({ 'chart-minute': `echo '${line}'` });
      assert.ok(
        answer.startsWith(
          "failed: the driver's chart-minute line has no firstMinute or whole waitedMs (its stderr is in the runner log)"
        ),
        `${line}\n${answer}\n${output}`
      );
      assert.ok(!driverCalls.some(call => call.startsWith('burst ')), driverCalls.join('\n'));
    }
  });

  it('a stop the driver cannot confirm: answers failed and sends no burst', () => {
    const { output, answer, driverCalls } = runBurst({
      steady: [
        `trap 'kill $t; echo "device-driver: steady: simdevice (pid 7) did not exit within 10 s of SIGTERM" >&2; exit 1' TERM`,
        `echo '{"op":"steady","event":"sending","count":1}'`,
        'tail -f /dev/null & t=$!',
        'wait $t',
      ].join('\n'),
    });
    assert.ok(
      answer.startsWith('failed: the steady sender could not confirm simdevice stopped'),
      answer
    );
    assert.ok(output.includes('did not exit within 10 s of SIGTERM'), output);
    assert.ok(!driverCalls.some(call => call.startsWith('burst ')), driverCalls.join('\n'));
  });
});
// #919: on every run, how many requests the app sent once more after no
// answer, counted from its request log by RequestLog.sentAgainMarker, which is
// read from RequestLog.swift here so the two cannot drift apart.
const REQUEST_LOG_SWIFT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'MeatGeekKit',
  'Sources',
  'MeatGeekKit',
  'RequestLog.swift'
);
const SENT_AGAIN = readFileSync(REQUEST_LOG_SWIFT, 'utf8').match(
  /static let sentAgainMarker = "([^"]+)"/
)?.[1];

// #656: on a failed test, the app's request log, each line through the
// driver's redact (Claim Codes masked) and prefixed `app-request: `.
describe("run-live-proof.sh: the app's request log on a failure (#656)", () => {
  it("prints it through the driver's redact, as app-request lines", () => {
    const { status, stdout, driverCalls } = runProof({
      requestLog: `+0.0 s POST /devices/claim sent ${CLAIM_CODE}\n+0.4 s POST /devices/claim 200\n`,
      testBody: () => '    exit 65',
    });
    assert.equal(status, 65, stdout);
    assert.ok(driverCalls.includes('redact'), driverCalls.join('\n'));
    assert.ok(!stdout.includes(CLAIM_CODE), stdout);
    assert.match(stdout, /^app-request: \+0\.0 s POST \/devices\/claim sent \[redacted\]$/m);
    assert.match(stdout, /^app-request: \+0\.4 s POST \/devices\/claim 200$/m);
  });
});

describe('run-live-proof.sh: the count of requests sent once more (#919)', () => {
  it('finds the marker in RequestLog.swift', () => {
    assert.equal(typeof SENT_AGAIN, 'string');
  });

  it('prints a METRIC line with the count, for the run summary', () => {
    const log = [
      '+0.0 s POST /devices/claim sent',
      `+15.0 s POST /devices/claim no answer in 15 s; ${SENT_AGAIN}`,
      '+16.2 s POST /devices/claim 200 after 16.2 s',
      `+20.0 s GET /devices no answer in 15 s; ${SENT_AGAIN}`,
      '',
    ].join('\n');
    const { status, stdout } = runProof({ requestLog: log });
    assert.equal(status, 0, stdout);
    assert.match(stdout, /^METRIC ios-requests-sent-again 2$/m);
  });

  it('prints 0 when the app sent nothing again', () => {
    const { stdout } = runProof({ requestLog: '+0.0 s GET /devices 200 after 0.4 s\n' });
    assert.match(stdout, /^METRIC ios-requests-sent-again 0$/m);
  });

  it('says the count is unknown when the app wrote no request log', () => {
    const { stdout } = runProof();
    assert.match(
      stdout,
      /^run-live-proof: API requests sent once more after no answer: unknown \(no request log from the app\)$/m
    );
    assert.doesNotMatch(stdout, /^METRIC ios-requests-sent-again/m);
  });
});

// #932: before the test launches the app, api-warm.mjs (the stand-in node)
// waits for the API the built app calls. Its PASS 0 or FAIL 0 line is printed
// as is, for the workflow's filter; on FAIL the test never starts.
function runWarm({ warmExit = 0, plist = true } = {}) {
  const result = runProof({
    warmExit,
    plist,
    testBody: root => `    echo started >> '${root}/tests-started.txt'`,
  });
  return { ...result, testStarted: result.read('tests-started.txt') !== '' };
}

describe('run-live-proof.sh: the API answers before the app launches (#932)', () => {
  it("asks api-warm.mjs for the built app's API base URL, prints its PASS 0 line, then starts the test", () => {
    const { status, stdout, nodeCalls, testStarted } = runWarm();
    assert.equal(status, 0, stdout);
    assert.equal(nodeCalls.length, 1, stdout);
    assert.match(
      nodeCalls[0],
      /\/apps\/ios\/scripts\/api-warm\.mjs https:\/\/api\.example\.test\/api$/
    );
    assert.ok(stdout.split('\n').includes(WARM_PASS), stdout);
    assert.equal(testStarted, true);
  });

  it('the API never answered: prints FAIL 0, never starts the test, exits 3 (xcodebuild exits 1 too)', () => {
    const { status, stdout, testStarted } = runWarm({ warmExit: 1 });
    assert.equal(status, 3, stdout);
    assert.ok(stdout.split('\n').includes(WARM_FAIL), stdout);
    assert.match(
      stdout,
      /^run-live-proof: the API at https:\/\/api\.example\.test\/api did not answer \(api-warm exited 1\); the test did not start$/m
    );
    assert.equal(testStarted, false);
  });

  it('a built app with no API base URL: a setup failure (2), naming the key', () => {
    const { status, stderr, nodeCalls, testStarted } = runWarm({ plist: false });
    assert.equal(status, 2, stderr);
    assert.match(stderr, /has no MeatGeekAPIBaseURL$/m);
    assert.equal(nodeCalls.length, 0);
    assert.equal(testStarted, false);
  });

  it('api-warm refused the URL (exit 2): a setup failure (2), not "the API did not answer"', () => {
    const { status, stdout, stderr, testStarted } = runWarm({ warmExit: 2 });
    assert.equal(status, 2, stderr);
    assert.match(
      stderr,
      /^run-live-proof: api-warm could not run against .* \(exited 2\); the test did not start$/m
    );
    assert.doesNotMatch(stdout, /did not answer/);
    assert.equal(testStarted, false);
  });
});

// #914: step 1 failing on Microsoft's side is retried once, past the TOTP
// window; anything else is not. The stand-in xcodebuild prints `firstLine` on
// its first test run and exits 65, then `PASS 1.` and exits 0; `date +%s`
// answers RETRY_NOW_S and `sleep` only records its argument.
const RETRY_NOW_S = 1765600207; // 7 s into a 30 s window: 23 s left, + 2 s.
const MICROSOFT_LOOKUP =
  'FAIL 1. sign in on the real Microsoft pages (21.3 s): Microsoft refused MEATGEEK_LIVE_UPN (step upn): Microsoft says "There was an issue looking up your account."';
const MICROSOFT_LOOKUP_AFTER_NEXT =
  'FAIL 1. sign in on the real Microsoft pages (40.1 s): Microsoft refused MEATGEEK_LIVE_UPN (step upn, after tapping Next once): Microsoft says "There was an issue looking up your account. Tap Next to try again."';
// After Next, Microsoft's error may have gone: no `Microsoft says` suffix.
const MICROSOFT_AFTER_NEXT_NO_ERROR =
  'FAIL 1. sign in on the real Microsoft pages (52.0 s): Microsoft refused MEATGEEK_LIVE_UPN (step upn, after tapping Next once)';
// The UPN step with no Microsoft error is not counted (only after Next).
const UPN_NO_ERROR =
  'FAIL 1. sign in on the real Microsoft pages (21.0 s): Microsoft refused MEATGEEK_LIVE_UPN (step upn)';
const MICROSOFT_NO_UPN_PAGE =
  "FAIL 1. sign in on the real Microsoft pages (158.4 s): Microsoft's UPN page: none of Microsoft's UPN page, the app's sign-in error, the signed-out screen within 90 s; on screen: the app still says \"Signing in…\"; no system alert; no sign-in sheet";
// #987: after the UPN, Microsoft's next page never appearing (runs
// 49580437464 and 49588767759: the web view on screen, XCTest unable to read it).
const MICROSOFT_NO_PASSWORD_PAGE =
  'FAIL 1. sign in on the real Microsoft pages (105.4 s): password: none of the password page, an error on the UPN page within 30 s';
const MICROSOFT_NO_SECOND_FACTOR_PAGE =
  'FAIL 1. sign in on the real Microsoft pages (106.4 s): second factor: none of the app, stay signed in, code, choose method, other way, password error within 30 s';
// #1082: the edit menu's Paste never appearing on a Microsoft sign-in
// field (runs 50663259976 and 50661024481): Microsoft's page not ready.
const PASTE_MENU_UPN =
  'FAIL 1. sign in on the real Microsoft pages (61.2 s): the Paste menu did not appear on the UPN field within 20 s (the field: hittable no, keyboard focus no)';
const PASTE_MENU_PASSWORD =
  'FAIL 1. sign in on the real Microsoft pages (105.9 s): the Paste menu did not appear on the password field within 20 s (the field: hittable yes, keyboard focus yes)';
const PASTE_MENU_CODE =
  'FAIL 1. sign in on the real Microsoft pages (130.4 s): the Paste menu did not appear on the code field within 20 s (the field: hittable yes, keyboard focus no)';
// The same failure on the app's own claim code field is ours: not retried.
const PASTE_MENU_CLAIM_CODE =
  'FAIL 3. claim the iOS device (24.0 s): the Paste menu did not appear on the claim code field within 20 s (the field: hittable yes, keyboard focus yes)';
const PASTE_MENU_CLAIM_CODE_STEP_1 =
  'FAIL 1. sign in on the real Microsoft pages (24.0 s): the Paste menu did not appear on the claim code field within 20 s (the field: hittable yes, keyboard focus yes)';
// The same wait at a later step is not step 1: not retried.
const STEP_2_NONE_OF =
  "FAIL 2. the Devices tab lists the acceptance user's devices (30.2 s): password: none of the password page, an error on the UPN page within 30 s";
// Only the password and second-factor waits are widened: a later wait in
// step 1 ending with none of its outcomes is not retried.
const STAY_SIGNED_IN_NONE_OF =
  'FAIL 1. sign in on the real Microsoft pages (140.2 s): stay signed in: none of the app, stay signed in, code error within 30 s';
const APP_SIGN_IN_ERROR =
  'FAIL 1. sign in on the real Microsoft pages (12.0 s): the app could not open Microsoft\'s sign-in: it says "Could not sign in."';
const PASSWORD_REFUSED =
  'FAIL 1. sign in on the real Microsoft pages (30.2 s): Microsoft rejected the password for MEATGEEK_LIVE_UPN (step password): Microsoft says "AADSTS50126: Your account or password is incorrect."';
const TOTP_REFUSED =
  'FAIL 1. sign in on the real Microsoft pages (44.0 s): Microsoft rejected the TOTP code (step totp): check MEATGEEK_LIVE_TOTP_SECRET and this Mac\'s clock: Microsoft says "AADSTS50076: You entered an expired code."';
const STEP_3_FAILED =
  "FAIL 3. claim the iOS device (30.1 s): Microsoft's UPN page: none of the claim form within 30 s";

function runRetry(
  firstLine,
  { shutdownFails = false, eraseFails = false, rebootFails = false } = {}
) {
  const root = newRoot('run-live-proof-retry-');
  const bin = standIns(root, { shutdownFails, eraseFails, rebootFails });
  const runs = join(root, 'runs.txt');
  const sleeps = join(root, 'sleeps.txt');
  const bundles = join(root, 'bundles.txt');
  writeFileSync(join(root, 'first.txt'), `${firstLine}\n`);
  executable(
    join(bin, 'date'),
    // Before the erase, the clock reads 10 s earlier (another point in the
    // TOTP window), so a wait measured before the erase gives another number.
    [
      'case "$*" in',
      `  *%s*) if grep -q '^simctl erase' '${join(root, 'xcrun-calls.txt')}'; then echo ${RETRY_NOW_S}; else echo ${RETRY_NOW_S - 10}; fi ;;`,
      '  *) echo 2026-12-13T00:00:00Z ;;',
      'esac',
    ].join('\n')
  );
  executable(join(bin, 'sleep'), `echo "$*" >> '${sleeps}'`);
  executable(
    join(bin, 'xcodebuild'),
    [
      'case "$1" in',
      '  test-without-building)',
      '    for a in "$@"; do [ -z "$next" ] || { echo "$a" >> ' +
        `'${bundles}'` +
        '; next=; }; [ "$a" != -resultBundlePath ] || next=1; done',
      '    b="$(tail -n 1 ' + `'${bundles}'` + ')"',
      '    [ ! -e "$b" ] || { echo "bundle exists" >&2; exit 70; }',
      '    mkdir "$b"',
      `    echo run >> '${runs}'`,
      `    echo test-without-building >> '${join(root, 'xcrun-calls.txt')}'`,
      `    if [ "$(wc -l < '${runs}' | tr -d ' ')" -eq 1 ]; then cat '${join(root, 'first.txt')}'; exit 65; fi`,
      "    echo 'PASS 1. sign in on the real Microsoft pages (20.0 s)'; exit 0 ;;",
      'esac',
      'exit 0',
    ].join('\n')
  );
  const result = run(root, bin);
  const read = path => (existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []);
  return {
    ...result,
    runs: read(runs).length,
    sleeps: read(sleeps),
    retryBundleKept: existsSync(join(root, 'proof-attempt-1.xcresult')),
    // simctl's calls and each test run, in order.
    simulator: read(join(root, 'xcrun-calls.txt')).filter(
      call => call === 'test-without-building' || /^simctl (shutdown|erase|boot)/.test(call)
    ),
  };
}

describe("run-live-proof.sh: one retry when step 1 fails on Microsoft's side (#914)", () => {
  for (const [name, line] of [
    ["Microsoft's error on its UPN page", MICROSOFT_LOOKUP],
    ["Microsoft's error on its UPN page, after the proof's one Next", MICROSOFT_LOOKUP_AFTER_NEXT],
    [
      "the UPN step after the proof's one Next, Microsoft's error gone",
      MICROSOFT_AFTER_NEXT_NO_ERROR,
    ],
    ["Microsoft's UPN page not appearing", MICROSOFT_NO_UPN_PAGE],
    ["Microsoft's password page not appearing after the UPN (#987)", MICROSOFT_NO_PASSWORD_PAGE],
    ["Microsoft's second-factor page not appearing (#987)", MICROSOFT_NO_SECOND_FACTOR_PAGE],
    ['the Paste menu not appearing on the UPN field (#1082)', PASTE_MENU_UPN],
    ['the Paste menu not appearing on the password field (#1082)', PASTE_MENU_PASSWORD],
    ['the Paste menu not appearing on the code field (#1082)', PASTE_MENU_CODE],
  ]) {
    it(`${name}: runs the proof once more; a pass then is a pass, and both attempts' lines are printed`, () => {
      const { status, output, runs, retryBundleKept } = runRetry(line);
      assert.equal(status, 0, output);
      assert.equal(runs, 2, output);
      assert.ok(output.includes(line), output);
      assert.match(output, /^PASS 1\. sign in on the real Microsoft pages/m);
      assert.match(output, /^METRIC ios-sign-in-retries 1$/m);
      assert.match(output, /^run-live-proof: attempt 1 failed at step 1 on Microsoft's side/m);
      // The retry writes the bundle the workflow reads; the first is kept aside.
      assert.ok(retryBundleKept, output);
    });
  }

  // #992: when attempt 1 got past the password, Microsoft's cookies stayed in
  // the simulator, and the retry met "Pick an account" (runs 50606688992,
  // 50671214744), never the fresh UPN page.
  it('erases the simulator between the attempts, so the retry signs in from nothing', () => {
    const { output, simulator } = runRetry(MICROSOFT_NO_SECOND_FACTOR_PAGE);
    assert.deepEqual(
      simulator,
      [
        'simctl bootstatus SIM-UDID -b',
        'test-without-building',
        'simctl shutdown SIM-UDID',
        'simctl erase SIM-UDID',
        'simctl bootstatus SIM-UDID -b',
        'test-without-building',
        'simctl shutdown SIM-UDID',
      ],
      output
    );
    assert.match(
      output,
      /^run-live-proof: retry: erased the simulator \(SIM-UDID\), so no Microsoft sign-in from attempt 1 is left \(#992\)$/m
    );
  });

  it('runs the retry on the simulator as it is when the erase fails, and says so', () => {
    const { status, output, runs, simulator } = runRetry(MICROSOFT_LOOKUP, { eraseFails: true });
    assert.equal(status, 0, output);
    assert.equal(runs, 2, output);
    // Shut down for the erase, so it is booted again before the retry.
    assert.deepEqual(
      simulator.slice(2, 6),
      [
        'simctl shutdown SIM-UDID',
        'simctl erase SIM-UDID',
        'simctl bootstatus SIM-UDID -b',
        'test-without-building',
      ],
      output
    );
    assert.match(
      output,
      /^run-live-proof: retry: simctl erase failed for SIM-UDID \(erase failed\); the retry runs on it as it is, with attempt 1's Microsoft sign-in in it$/m
    );
    assert.doesNotMatch(output, /retry: erased the simulator/);
  });

  // simctl refuses to shut down a simulator that is already shut down; the
  // erase still runs, and its own answer decides.
  it('erases the simulator when its shutdown fails, and says the shutdown failed', () => {
    const { status, output, runs, simulator } = runRetry(MICROSOFT_LOOKUP, { shutdownFails: true });
    assert.equal(status, 0, output);
    assert.equal(runs, 2, output);
    assert.deepEqual(
      simulator.slice(2, 6),
      [
        'simctl shutdown SIM-UDID',
        'simctl erase SIM-UDID',
        'simctl bootstatus SIM-UDID -b',
        'test-without-building',
      ],
      output
    );
    assert.match(
      output,
      /^run-live-proof: retry: simctl shutdown failed for SIM-UDID \(it may already be shut down\); erasing it anyway$/m
    );
    assert.match(
      output,
      /^run-live-proof: retry: erased the simulator \(SIM-UDID\), so no Microsoft sign-in from attempt 1 is left \(#992\)$/m
    );
  });

  it('runs the retry when the erased simulator does not boot again, and says it was erased', () => {
    const { status, output, runs, simulator } = runRetry(MICROSOFT_LOOKUP, { rebootFails: true });
    assert.equal(status, 0, output);
    assert.equal(runs, 2, output);
    assert.deepEqual(
      simulator.slice(2, 6),
      [
        'simctl shutdown SIM-UDID',
        'simctl erase SIM-UDID',
        'simctl bootstatus SIM-UDID -b',
        'test-without-building',
      ],
      output
    );
    assert.match(
      output,
      /^run-live-proof: retry: erased the simulator \(SIM-UDID\), but it did not boot again; xcodebuild boots it for the retry$/m
    );
    assert.doesNotMatch(output, /erase failed|no Microsoft sign-in from attempt 1 is left/);
  });

  it('says so when the simulator does not boot again after a failed erase', () => {
    const { status, output, runs } = runRetry(MICROSOFT_LOOKUP, {
      eraseFails: true,
      rebootFails: true,
    });
    assert.equal(status, 0, output);
    assert.equal(runs, 2, output);
    assert.match(
      output,
      /^run-live-proof: retry: the simulator \(SIM-UDID\) did not boot again after the failed erase; xcodebuild boots it for the retry$/m
    );
    assert.match(output, /^run-live-proof: retry: simctl erase failed for SIM-UDID/m);
  });

  // Measured after the erase and boot, which can take minutes (#992).
  it('waits past the TOTP window the first attempt ended in before the retry', () => {
    const { output, sleeps } = runRetry(MICROSOFT_LOOKUP);
    // 7 s into the window: 23 s to its end, + 2 s slack.
    assert.ok(sleeps.includes('25'), `${sleeps.join(' ')}\n${output}`);
    assert.match(
      output,
      /^run-live-proof: retry: waiting 25 s, past the TOTP window attempt 1 ended in$/m
    );
    const waitAt = output.indexOf('retry: waiting 25 s');
    assert.ok(
      waitAt > output.indexOf(MICROSOFT_LOOKUP) && waitAt < output.indexOf('PASS 1.'),
      output
    );
  });

  for (const [name, line] of [
    ["the app's own sign-in error", APP_SIGN_IN_ERROR],
    ['a refused password', PASSWORD_REFUSED],
    ['a refused TOTP code', TOTP_REFUSED],
    ['a step 3 failure', STEP_3_FAILED],
    ["a step 2 failure shaped like step 1's password wait (#987)", STEP_2_NONE_OF],
    ['the UPN step with no Microsoft error and no Next', UPN_NO_ERROR],
    ["step 1's stay-signed-in wait ending with none of its pages", STAY_SIGNED_IN_NONE_OF],
    ['the Paste menu not appearing on the claim code field (#1082)', PASTE_MENU_CLAIM_CODE],
    [
      'the Paste menu not appearing on the claim code field, at step 1 (#1082)',
      PASTE_MENU_CLAIM_CODE_STEP_1,
    ],
  ]) {
    it(`${name}: no retry; the run fails with the first attempt's status`, () => {
      const { status, output, runs } = runRetry(line);
      assert.equal(status, 65, output);
      assert.equal(runs, 1, output);
      assert.match(output, /^METRIC ios-sign-in-retries 0$/m);
      assert.doesNotMatch(output, /running the proof once more/);
    });
  }
});
