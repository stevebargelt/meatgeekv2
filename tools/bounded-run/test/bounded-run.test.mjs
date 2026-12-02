// #405 — bounded-run: a CI step that stops making progress is dumped, killed and
// run once more, instead of holding the job until its timeout.
//
// No real time: the limit is a fake timer each test fires by hand. The commands
// are real processes (the dump reads /proc), and the one that hangs waits on a
// listening socket (port 0), not on a clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { boundedRun, describeProcessGroup, parseArgs } from '../lib.mjs';

const NODE = process.execPath;
// Stays alive with no timer: a server listening on an OS-chosen port.
const HANG = "require('net').createServer().listen(0, '127.0.0.1')";
// Exits 0 if the marker file exists; otherwise creates it and hangs.
const HANG_ONCE = marker =>
  `const fs = require('fs'); if (fs.existsSync(${JSON.stringify(marker)})) process.exit(0);` +
  ` fs.writeFileSync(${JSON.stringify(marker)}, ''); ${HANG}`;

/** A fake limit: records each armed timer; `fire()` expires the oldest one still armed. */
function fakeTimer() {
  const armed = [];
  let waiter = null;
  return {
    start(ms, fn) {
      const t = { ms, fn, cancelled: false };
      armed.push(t);
      if (waiter) waiter();
      return () => {
        t.cancelled = true;
      };
    },
    armed,
    /** Resolves once at least `n` timers have been armed. */
    async armedCount(n) {
      while (armed.length < n) await new Promise(res => (waiter = res));
    },
    fire() {
      const t = armed.find(x => !x.cancelled && !x.fired);
      assert.ok(t, 'no armed timer to fire');
      t.fired = true;
      t.fn();
    },
  };
}

function capture() {
  const lines = [];
  return { log: line => lines.push(line), text: () => lines.join('\n') };
}

test('a command that exits is run once and its exit code is returned', async () => {
  const timer = fakeTimer();
  const out = capture();
  const code = await boundedRun({
    command: NODE,
    args: ['-e', 'process.exit(3)'],
    limitMs: 180_000,
    attempts: 2,
    startTimer: timer.start,
    log: out.log,
  });
  assert.equal(code, 3, 'a failure is the command’s own, never retried');
  assert.equal(timer.armed.length, 1);
  assert.equal(timer.armed[0].ms, 180_000);
  assert.ok(timer.armed[0].cancelled, 'the limit is disarmed once the command exits');
  assert.equal(out.text(), '');
});

test('a command killed by a signal returns 128 + the signal number', async () => {
  const code = await boundedRun({
    command: NODE,
    args: ['-e', "process.kill(process.pid, 'SIGTERM')"],
    limitMs: 1000,
    attempts: 1,
    startTimer: fakeTimer().start,
    log: () => {},
  });
  assert.equal(code, 128 + 15);
});

test('a hang past the limit is dumped, killed with its whole group, and fails with 124', async () => {
  const timer = fakeTimer();
  const out = capture();
  let pid;
  const run = boundedRun({
    command: NODE,
    // The parent forks a grandchild that also hangs: both must be killed.
    args: [
      '-e',
      `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(HANG)}], { stdio: 'ignore' }); ${HANG}`,
    ],
    limitMs: 5000,
    attempts: 1,
    startTimer: timer.start,
    log: out.log,
    onSpawn: child => (pid = child.pid),
  });
  await timer.armedCount(1);
  // Let the grandchild appear in the group before the dump, so the dump shows it.
  await waitFor(() => groupMembers(pid).length >= 2);
  const members = groupMembers(pid);
  timer.fire();
  assert.equal(await run, 124);
  const text = out.text();
  assert.match(text, /::error::.*did not finish within 5s \(attempt 1 of 1\)/);
  for (const p of members) {
    assert.match(text, new RegExp(`^pid ${p} `, 'm'), `the dump names pid ${p}`);
    assert.equal(alive(p), false, `pid ${p} is killed`);
  }
  assert.match(text, /State:/);
  assert.match(text, /thread \d+ /, 'each thread is listed');
  assert.match(text, /::error::.*gave up after 1 attempt/);
});

test('a hang on the first attempt is retried, and the retry’s exit code is returned', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bounded-run-'));
  try {
    const marker = path.join(dir, 'ran-once');
    const timer = fakeTimer();
    const out = capture();
    const run = boundedRun({
      command: NODE,
      args: ['-e', HANG_ONCE(marker)],
      limitMs: 180_000,
      attempts: 2,
      startTimer: timer.start,
      log: out.log,
    });
    await timer.armedCount(1);
    await waitFor(() => existsSync(marker));
    timer.fire();
    assert.equal(await run, 0);
    assert.equal(timer.armed.length, 2, 'the retry gets its own limit');
    assert.ok(timer.armed[1].cancelled);
    assert.match(
      out.text(),
      /::warning::.*did not finish within 180s \(attempt 1 of 2\); running it again/
    );
    assert.doesNotMatch(out.text(), /::error::/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a command that cannot be started fails with 127 and says why, not with 1', async () => {
  const timer = fakeTimer();
  const out = capture();
  const code = await boundedRun({
    command: '/nonexistent/bounded-run-no-such-command',
    args: [],
    limitMs: 180_000,
    attempts: 2,
    startTimer: timer.start,
    log: out.log,
  });
  assert.equal(code, 127);
  assert.equal(timer.armed.length, 1, 'not retried');
  assert.ok(timer.armed[0].cancelled);
  assert.match(out.text(), /::error::bounded-run: could not start .*ENOENT/);
});

test('a hang whose processes outlive the kill is not retried', async () => {
  const timer = fakeTimer();
  const out = capture();
  const waited = [];
  let pid;
  const run = boundedRun({
    command: NODE,
    args: ['-e', HANG],
    limitMs: 180_000,
    attempts: 2,
    startTimer: timer.start,
    log: out.log,
    onSpawn: child => (pid = child.pid),
    // Stands in for a process in state D, which SIGKILL cannot end.
    waitForGroupExit: async pgid => (waited.push(pgid), false),
  });
  await timer.armedCount(1);
  timer.fire();
  assert.equal(await run, 124);
  assert.deepEqual(waited, [pid]);
  assert.equal(timer.armed.length, 1, 'no second attempt beside a survivor');
  assert.match(out.text(), /::error::bounded-run: .* outlived SIGKILL; not running it again/);
  assert.doesNotMatch(out.text(), /gave up after/);
});

test('describeProcessGroup lists each member of the group with its threads', () => {
  const text = describeProcessGroup(pgidOf(process.pid));
  assert.match(text, new RegExp(`^pid ${process.pid} `, 'm'));
  assert.match(text, /State:\s+\S/);
  assert.match(text, /^ {2}thread \d+ /m);
});

test('describeProcessGroup says so when nothing is in the group', () => {
  assert.match(describeProcessGroup(2 ** 22 + 7), /no process in group/);
});

test('describeProcessGroup says so where there is no /proc', () => {
  assert.match(describeProcessGroup(1, { procRoot: '/nonexistent-proc' }), /no \/proc/);
});

test('parseArgs reads the limit, the attempts and the command after --', () => {
  assert.deepEqual(
    parseArgs([
      '--limit-seconds',
      '180',
      '--attempts',
      '2',
      '--',
      'npx',
      'nx',
      'lint',
      'api-specs',
    ]),
    { limitMs: 180_000, attempts: 2, command: 'npx', args: ['nx', 'lint', 'api-specs'] }
  );
  assert.deepEqual(parseArgs(['--limit-seconds', '60', '--', 'true']), {
    limitMs: 60_000,
    attempts: 1,
    command: 'true',
    args: [],
  });
});

test('parseArgs refuses a missing or bad limit, bad attempts, or no command', () => {
  for (const argv of [
    ['--', 'true'],
    ['--limit-seconds', '0', '--', 'true'],
    ['--limit-seconds', 'x', '--', 'true'],
    ['--limit-seconds', '5', '--attempts', '0', '--', 'true'],
    ['--limit-seconds', '5'],
    ['--limit-seconds', '5', '--'],
    ['--limit-seconds', '5', '--what', '--', 'true'],
  ]) {
    assert.throws(() => parseArgs(argv), /usage/, argv.join(' '));
  }
});

// --- helpers reading /proc, the same source the dump reads --------------------

function pgidOf(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
}

function groupMembers(pgid) {
  return readdirSync('/proc')
    .filter(d => /^\d+$/.test(d))
    .filter(d => {
      try {
        return pgidOf(Number(d)) === pgid;
      } catch {
        return false;
      }
    })
    .map(Number);
}

function alive(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
  } catch {
    return false;
  }
}

/** Waits for a condition on the event loop (setImmediate), not on a clock. */
async function waitFor(cond) {
  while (!cond()) await new Promise(res => setImmediate(res));
}
