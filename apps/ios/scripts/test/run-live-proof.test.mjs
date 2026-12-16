// #804: run-live-proof.sh's simdevice failure messages. The script runs against
// a stand-in simdevice (and stand-in plutil, xcrun and xcodebuild) that writes
// the routine `iothub: hub assigned` first and the error last, then exits 1:
// the failure names the error, and nothing shaped like a claim code is printed.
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
const HUB_ASSIGNED = '{"from":"","level":"info","msg":"iothub: hub assigned","hub":"hub.example"}';
const ERROR_LINE = '{"level":"error","msg":"simdevice: connect: not authorized"}';

const roots = [];
after(() => roots.forEach(root => rmSync(root, { recursive: true, force: true })));

function executable(path, body) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

/**
 * Runs the script with a stand-in simdevice. `step` is the simdevice step that
 * fails ('twin', 'claim' or 'send'); `stderr` is what it writes before exiting 1.
 * `requestLog`, when given, is the app's request log in its simulator container.
 */
function runFailing(step, stderr, requestLog) {
  const root = mkdtempSync(join(tmpdir(), 'run-live-proof-'));
  roots.push(root);
  const bin = join(root, 'bin');
  const state = join(root, 'state');
  mkdirSync(bin);
  mkdirSync(state);
  writeFileSync(join(root, 'stderr.txt'), stderr);
  const failIf = name => (step === name ? `cat '${join(root, 'stderr.txt')}' >&2; exit 1` : ':');
  // 'during': the sender sends a reading, then waits on a fifo until the test
  // (xcodebuild test-without-building) starts, and exits 1. That stand-in
  // xcodebuild returns only once the sender (the script's $!) is gone, reaped
  // by the script, so the script's `kill -0` after the test always sees it
  // exited. No clock.
  const fifo = join(root, 'test-started');
  const pidFile = join(root, 'sender.pid');
  spawnSync('mkfifo', [fifo]);
  const sendDuring =
    step === 'during'
      ? `echo $$ $PPID > '${pidFile}'; echo '{"reading":1}'; read _ < '${fifo}'; ${failIf('during')}`
      : failIf('send');
  executable(
    join(bin, 'simdevice'),
    [
      'case "$1" in',
      `  claim-code) ${failIf('claim')}; echo '{"state":"claimed"}'; exit 0 ;;`,
      `  --twin) ${failIf('twin')}; exit 0 ;;`,
      `  *) ${sendDuring}; exit 0 ;;`,
      'esac',
    ].join('\n')
  );
  let container;
  if (requestLog !== undefined) {
    container = join(root, 'container');
    mkdirSync(join(container, 'Library', 'Caches'), { recursive: true });
    writeFileSync(join(container, 'Library', 'Caches', 'meatgeek-requests.log'), requestLog);
  }
  standIns(bin, container);
  executable(
    join(bin, 'xcodebuild'),
    step === 'during'
      ? [
          'case "$1" in',
          '  test-without-building)',
          `    echo go > '${fifo}'`,
          // The script's $! is the stand-in itself (#935: env execs it), whose
          // parent is the script, xcodebuild's grandparent (#914: xcodebuild
          // runs in a pipeline in a subshell). Were $! ever a subshell again,
          // it would be the stand-in's parent.
          `    read self parent < '${pidFile}'`,
          '    script=$(ps -o ppid= -p "$PPID" | tr -d " ")',
          '    pid=$parent; [ "$parent" != "$script" ] || pid=$self',
          '    while kill -0 "$pid" 2>/dev/null; do :; done ;;',
          'esac',
          'exit 0',
        ].join('\n')
      : 'exit 0'
  );
  return run(root, bin, state);
}

const API_BASE_URL = 'https://api.example.test/api';
const WARM_PASS = 'PASS 0. api warm after 7 s (GET /health/cosmos answered 401)';
const WARM_FAIL = 'FAIL 0. the API did not answer within 3 min (GET /health/cosmos: no answer)';

/**
 * plutil, xcrun and node, as every run here needs them. `container`, when
 * given, is what `simctl get_app_container` answers. node stands for
 * api-warm.mjs (#932): it records its arguments in node-calls.txt and
 * passes; with `warmExit` 1 it prints api-warm's FAIL 0 line and exits 1, and
 * with 2 it exits 2 as api-warm does on a URL it refuses.
 */
function standIns(bin, container, { warmExit = 0 } = {}) {
  const warm = {
    0: `echo '${WARM_PASS}'`,
    1: `echo '${WARM_FAIL}'; exit 1`,
    2: `echo 'api-warm: the API base URL must be an http(s) URL' >&2; exit 2`,
  }[warmExit];
  // plutil -extract KEY raw -o - FILE: the built app's API base URL, and
  // `claimed` for the stand-in claim-code's state.
  executable(
    join(bin, 'plutil'),
    `case "$*" in *MeatGeekAPIBaseURL*) echo '${API_BASE_URL}' ;; *) echo claimed ;; esac`
  );
  executable(join(bin, 'node'), `echo "$*" >> '${join(dirname(bin), 'node-calls.txt')}'; ${warm}`);
  executable(
    join(bin, 'xcrun'),
    [
      'case "$*" in',
      '  *show-sdk-version*) echo 26.0 ;;',
      '  *"list runtimes"*) echo \'{"runtimes":[{"platform":"iOS","isAvailable":true,"version":"26.0","identifier":"rt"}]}\' ;;',
      '  *create*) echo SIM-UDID ;;',
      container
        ? `  *get_app_container*) echo '${container}' ;;`
        : '  *get_app_container*) exit 1 ;;',
      'esac',
    ].join('\n')
  );
}

/**
 * The script's environment with the stand-ins in `bin` first on PATH, and
 * the built app's Info.plist where xcodebuild would put it.
 */
function run(root, bin, state) {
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
    ACCEPTANCE_IOS_STATE_DIR: state,
    ACCEPTANCE_DPS_ID_SCOPE: 'scope',
    ACCEPTANCE_SIMDEVICE_BIN: join(bin, 'simdevice'),
    ACCEPTANCE_RUN_ID: 'run',
    IOS_LIVE_RESULT_BUNDLE: join(root, 'proof.xcresult'),
    IOS_LIVE_DERIVED_DATA: join(root, 'dd'),
  };
  const result = spawnSync('/bin/bash', [SCRIPT], { env, encoding: 'utf8', cwd: root });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: result.stdout + result.stderr,
  };
}

const MESSAGES = {
  twin: "simdevice could not sync ios-device's twin",
  claim: 'simdevice claim-code exited 1',
  send: 'simdevice exited 1 before sending a reading',
};

describe('run-live-proof.sh: a failing simdevice step', () => {
  for (const [step, message] of Object.entries(MESSAGES)) {
    it(`${step}: the failure names simdevice's error line, not only its first line`, () => {
      const { status, stderr } = runFailing(step, `${HUB_ASSIGNED}\n\n${ERROR_LINE}\n`);
      assert.equal(status, 2, stderr);
      assert.match(stderr, new RegExp(`^run-live-proof: ${message}; its stderr:$`, 'm'));
      assert.ok(stderr.includes(`run-live-proof:   stderr: ${ERROR_LINE}`), stderr);
      assert.ok(stderr.includes(`run-live-proof:   stderr: ${HUB_ASSIGNED}`), stderr);
    });
  }

  it('prints the first and the last 5 non-empty lines, every one a run-live-proof line', () => {
    const lines = Array.from({ length: 9 }, (_, i) => `line ${i + 1}`);
    const { stderr } = runFailing('send', `${lines.join('\n')}\n`);
    const printed = stderr
      .split('\n')
      .filter(line => line.startsWith('run-live-proof:   stderr: '))
      .map(line => line.slice('run-live-proof:   stderr: '.length));
    assert.deepEqual(printed, ['line 1', '...', 'line 5', 'line 6', 'line 7', 'line 8', 'line 9']);
    assert.ok(
      stderr
        .split('\n')
        .filter(line => line !== '')
        .every(line => line.startsWith('run-live-proof: ')),
      stderr
    );
  });

  it('says so when simdevice wrote nothing to stderr', () => {
    const { stderr } = runFailing('twin', '');
    assert.ok(
      stderr.includes('run-live-proof:   stderr: (simdevice wrote nothing to stderr)'),
      stderr
    );
  });

  it('masks a claim code on every printed line, not only the first', () => {
    const { output } = runFailing(
      'claim',
      `${HUB_ASSIGNED}\nminted ${CLAIM_CODE}\nmiddle\nmiddle\nmiddle\nboom: read ${CLAIM_CODE} failed\n`
    );
    assert.ok(!output.includes(CLAIM_CODE), output);
    assert.ok(output.includes('run-live-proof:   stderr: minted [redacted]'), output);
    assert.ok(output.includes('run-live-proof:   stderr: boom: read [redacted] failed'), output);
  });

  it('masks two claim codes one space apart on one line', () => {
    const { output } = runFailing('claim', `codes ${CLAIM_CODE} ${CLAIM_CODE} ${CLAIM_CODE}\n`);
    assert.ok(!output.includes(CLAIM_CODE), output);
    assert.ok(
      output.includes('run-live-proof:   stderr: codes [redacted] [redacted] [redacted]'),
      output
    );
  });

  it('a sender that exits during the test: the note names its error line', () => {
    const { status, stdout } = runFailing('during', `${HUB_ASSIGNED}\n${ERROR_LINE}\n`);
    assert.equal(status, 0, stdout);
    assert.match(
      stdout,
      /^run-live-proof: simdevice: exited 1 during the test, after 1 readings; its stderr:$/m
    );
    assert.ok(stdout.includes(`run-live-proof:   stderr: ${ERROR_LINE}`), stdout);
    assert.ok(stdout.includes(`run-live-proof:   stderr: ${HUB_ASSIGNED}`), stdout);
  });
});

// #879: the proof's background step. The stand-in xcodebuild plays the test:
// it writes `backgrounded` in the handshake directory the script hands it,
// then waits for `sent` or `failed`. Stand-in `date` and `sleep` stand for the
// clock: `date +%s` is 50 s into a minute, and `sleep` only records its
// argument, so the wait past the claim's minute (#891) is read, not waited.
const NOW_S = 1765434590; // 2026-12-11T06:29:50Z
const START = '2026-12-11T06:30:02Z';

function runBurst({ burstFails }) {
  const root = mkdtempSync(join(tmpdir(), 'run-live-proof-'));
  roots.push(root);
  const bin = join(root, 'bin');
  const state = join(root, 'state');
  mkdirSync(bin);
  mkdirSync(state);
  const calls = join(root, 'simdevice-calls.txt');
  const sleeps = join(root, 'sleeps.txt');
  const answer = join(root, 'answer.txt');
  const senderPid = join(root, 'sender.pid');
  const senderAtAnswer = join(root, 'sender-at-answer.txt');
  executable(
    join(bin, 'simdevice'),
    [
      'case "$*" in',
      '  claim-code*) echo \'{"state":"claimed"}\'; exit 0 ;;',
      '  --twin*) exit 0 ;;',
      `  *--smoker*) echo "$*" >> '${calls}'; ${
        burstFails ? "echo 'iothub: refused' >&2; exit 1" : 'echo \'{"reading":1}\'; exit 0'
      } ;;`,
      // The steady sender: records its pid (exec keeps it), sends one
      // reading, then runs until the script stops it (#935).
      `  *) echo "$*" >> '${calls}'; echo $$ > '${senderPid}'; echo '{"reading":1}'; exec tail -f /dev/null ;;`,
      'esac',
    ].join('\n')
  );
  executable(join(bin, 'date'), `case "$*" in *%s*) echo ${NOW_S} ;; *) echo ${START} ;; esac`);
  executable(join(bin, 'sleep'), `echo "$*" >> '${sleeps}'`);
  standIns(bin);
  executable(
    join(bin, 'xcodebuild'),
    [
      'case "$1" in',
      '  test-without-building)',
      '    d="$TEST_RUNNER_MEATGEEK_LIVE_HANDSHAKE_DIR"',
      '    [ -d "$d" ] || exit 3',
      '    echo now > "$d/backgrounded"',
      '    while [ ! -e "$d/sent" ] && [ ! -e "$d/failed" ]; do :; done',
      `    for f in sent failed; do [ ! -e "$d/$f" ] || printf '%s: %s' "$f" "$(cat "$d/$f")" > '${answer}'; done`,
      // #935: the steady simdevice process itself, once the burst has answered.
      `    if kill -0 "$(cat '${senderPid}')" 2>/dev/null; then echo running; else echo stopped; fi > '${senderAtAnswer}' ;;`,
      'esac',
      'exit 0',
    ].join('\n')
  );
  const result = run(root, bin, state);
  const read = path => (existsSync(path) ? readFileSync(path, 'utf8') : '');
  // #935: whether the steady simdevice outlived the script; stop it if so.
  const pid = Number(read(senderPid).trim());
  let senderOutlivedScript = false;
  if (pid > 0) {
    try {
      process.kill(pid, 0);
      senderOutlivedScript = true;
      process.kill(pid, 'SIGKILL');
    } catch {
      // ESRCH: gone, as it should be.
    }
  }
  return {
    ...result,
    senderAtAnswer: read(senderAtAnswer).trim(),
    senderOutlivedScript,
    calls: read(calls).trim().split('\n'),
    sleeps: read(sleeps).trim().split('\n'),
    answer: read(answer),
  };
}

describe('run-live-proof.sh: the burst while the app is in the background (#879)', () => {
  // #881: the burst is the run's last Reading, so the proof's step 7 sees the
  // live panel leave Live: the steady sender is not started again.
  it('waits past the next whole minute, sends 5 Readings at 150 °F stamped from then, leaves the sender stopped, answers sent', () => {
    const { status, output, calls, sleeps, answer } = runBurst({ burstFails: false });
    assert.equal(status, 0, output);
    // 06:29:50 (+1 s for the dropped fraction) → 06:30:00 + 2 s skew: 12 s.
    assert.ok(sleeps.includes('12'), `${sleeps.join(' ')}\n${output}`);
    assert.deepEqual(
      calls,
      ['--count 900 --interval 2s', `--count 5 --smoker 150 --start ${START} --step 200ms`],
      output
    );
    assert.equal(answer, `sent: 5 readings from ${START}, 200ms apart`, output);
    assert.match(
      output,
      /^run-live-proof: burst: sent 5 readings at 150 °F stamped from .*; no more readings this run \(#881\)$/m
    );
    assert.match(output, /^run-live-proof: simdevice: stopped; it sent 1 readings as /m);
  });

  // #935: stop_sender killed only the background subshell that ran the
  // simdevice function; the simdevice binary under it kept sending (216
  // readings in run 49170073267), so step 7 never saw the panel leave Live.
  it('stops the steady simdevice process itself before the burst, not only its shell', () => {
    const { output, senderAtAnswer, senderOutlivedScript } = runBurst({ burstFails: false });
    assert.equal(senderAtAnswer, 'stopped', output);
    assert.equal(senderOutlivedScript, false, output);
  });

  it('a burst simdevice that fails: answers failed, leaves the sender stopped, prints its stderr', () => {
    const { output, calls, answer } = runBurst({ burstFails: true });
    assert.equal(calls.length, 2, output);
    assert.equal(answer, 'failed: simdevice exited 1 (its stderr is in the runner log)', output);
    assert.match(output, /^run-live-proof: burst: simdevice exited 1; its stderr:$/m);
    assert.ok(output.includes('run-live-proof:   stderr: iothub: refused'), output);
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
    const { status, stdout } = runFailing('during', `${ERROR_LINE}\n`, log);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /^METRIC ios-requests-sent-again 2$/m);
  });

  it('prints 0 when the app sent nothing again', () => {
    const { stdout } = runFailing(
      'during',
      `${ERROR_LINE}\n`,
      '+0.0 s GET /devices 200 after 0.4 s\n'
    );
    assert.match(stdout, /^METRIC ios-requests-sent-again 0$/m);
  });

  it('says the count is unknown when the app wrote no request log', () => {
    const { stdout } = runFailing('during', `${ERROR_LINE}\n`);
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
  const root = mkdtempSync(join(tmpdir(), 'run-live-proof-'));
  roots.push(root);
  const bin = join(root, 'bin');
  const state = join(root, 'state');
  mkdirSync(bin);
  mkdirSync(state);
  const tests = join(root, 'tests-started.txt');
  executable(
    join(bin, 'simdevice'),
    [
      'case "$1" in',
      '  claim-code) echo \'{"state":"claimed"}\'; exit 0 ;;',
      '  --twin) exit 0 ;;',
      // The steady sender: one reading, then runs until the script stops it.
      '  *) echo \'{"reading":1}\'; exec tail -f /dev/null ;;',
      'esac',
    ].join('\n')
  );
  standIns(bin, undefined, { warmExit });
  if (!plist) {
    // The stand-in plutil finds no API base URL.
    executable(
      join(bin, 'plutil'),
      'case "$*" in *MeatGeekAPIBaseURL*) exit 1 ;; *) echo claimed ;; esac'
    );
  }
  executable(
    join(bin, 'xcodebuild'),
    `case "$1" in test-without-building) echo started >> '${tests}' ;; esac\nexit 0`
  );
  const result = run(root, bin, state);
  const read = path => (existsSync(path) ? readFileSync(path, 'utf8') : '');
  return {
    ...result,
    nodeCalls: read(join(root, 'node-calls.txt')).trim().split('\n').filter(Boolean),
    testStarted: read(tests) !== '',
  };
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

function runRetry(firstLine) {
  const root = mkdtempSync(join(tmpdir(), 'run-live-proof-retry-'));
  roots.push(root);
  const bin = join(root, 'bin');
  const state = join(root, 'state');
  mkdirSync(bin);
  mkdirSync(state);
  const runs = join(root, 'runs.txt');
  const sleeps = join(root, 'sleeps.txt');
  const bundles = join(root, 'bundles.txt');
  writeFileSync(join(root, 'first.txt'), `${firstLine}\n`);
  executable(
    join(bin, 'simdevice'),
    [
      'case "$*" in',
      '  claim-code*) echo \'{"state":"claimed"}\'; exit 0 ;;',
      '  --twin*) exit 0 ;;',
      `  *) echo '{"reading":1}'; exec tail -f /dev/null ;;`,
      'esac',
    ].join('\n')
  );
  executable(
    join(bin, 'date'),
    `case "$*" in *%s*) echo ${RETRY_NOW_S} ;; *) echo 2026-12-13T00:00:00Z ;; esac`
  );
  executable(join(bin, 'sleep'), `echo "$*" >> '${sleeps}'`);
  standIns(bin);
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
      `    if [ "$(wc -l < '${runs}' | tr -d ' ')" -eq 1 ]; then cat '${join(root, 'first.txt')}'; exit 65; fi`,
      "    echo 'PASS 1. sign in on the real Microsoft pages (20.0 s)'; exit 0 ;;",
      'esac',
      'exit 0',
    ].join('\n')
  );
  const result = run(root, bin, state);
  const read = path => (existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []);
  return {
    ...result,
    runs: read(runs).length,
    sleeps: read(sleeps),
    retryBundleKept: existsSync(join(root, 'proof-attempt-1.xcresult')),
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
