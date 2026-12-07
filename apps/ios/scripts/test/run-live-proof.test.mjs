// #804: run-live-proof.sh's simdevice failure messages. The script runs against
// a stand-in simdevice (and stand-in plutil, xcrun and xcodebuild) that writes
// the routine `iothub: hub assigned` first and the error last, then exits 1:
// the failure names the error, and nothing shaped like a claim code is printed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
 */
function runFailing(step, stderr) {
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
  // xcodebuild returns only once the sender's background subshell (the
  // script's $!, the stand-in's parent) is gone, reaped by the script, so the
  // script's `kill -0` after the test always sees it exited. No clock.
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
  // plutil -extract state raw -o - FILE: the stand-in claim-code reports `claimed`.
  executable(join(bin, 'plutil'), 'echo claimed');
  executable(
    join(bin, 'xcrun'),
    [
      'case "$*" in',
      '  *show-sdk-version*) echo 26.0 ;;',
      '  *"list runtimes"*) echo \'{"runtimes":[{"platform":"iOS","isAvailable":true,"version":"26.0","identifier":"rt"}]}\' ;;',
      '  *create*) echo SIM-UDID ;;',
      'esac',
    ].join('\n')
  );
  executable(
    join(bin, 'xcodebuild'),
    step === 'during'
      ? [
          'case "$1" in',
          '  test-without-building)',
          `    echo go > '${fifo}'`,
          // The script's $! is the stand-in's parent subshell (bash 3.2), or
          // the stand-in itself when bash execs the subshell's last command
          // (newer bash): then the parent is the script, xcodebuild's parent.
          `    read self parent < '${pidFile}'`,
          '    pid=$parent; [ "$parent" != "$PPID" ] || pid=$self',
          '    while kill -0 "$pid" 2>/dev/null; do :; done ;;',
          'esac',
          'exit 0',
        ].join('\n')
      : 'exit 0'
  );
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
