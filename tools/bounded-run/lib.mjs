// #405 — bounded-run: runs a CI step's command with a time limit. A run that
// passes the limit has every process in its group described from /proc (state,
// kernel wait channel and current syscall of each thread), is killed, and is
// run again up to --attempts times. Only a timeout is retried: a command that
// exits, whatever its code, is never run again.
import { spawn as nodeSpawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { constants } from 'node:os';

export const TIMED_OUT = 124; // the code timeout(1) uses
export const NOT_STARTED = 127; // the shell's "command not found"

const USAGE = 'usage: bounded-run.mjs --limit-seconds N [--attempts N] -- <command> [args...]';

/** argv (without node and the script) → { limitMs, attempts, command, args }. Throws on bad input. */
export function parseArgs(argv) {
  const sep = argv.indexOf('--');
  if (sep === -1 || sep === argv.length - 1) throw new Error(`${USAGE} (no command after --)`);
  const opts = argv.slice(0, sep);
  let limitSeconds;
  let attempts = 1;
  for (let i = 0; i < opts.length; i += 2) {
    const value = opts[i + 1];
    if (opts[i] === '--limit-seconds') limitSeconds = positiveInt(value, '--limit-seconds');
    else if (opts[i] === '--attempts') attempts = positiveInt(value, '--attempts');
    else throw new Error(`${USAGE} (unknown option ${opts[i]})`);
  }
  if (limitSeconds === undefined) throw new Error(`${USAGE} (--limit-seconds is required)`);
  return {
    limitMs: limitSeconds * 1000,
    attempts,
    command: argv[sep + 1],
    args: argv.slice(sep + 2),
  };
}

function positiveInt(value, name) {
  if (!/^\d+$/.test(value ?? '') || Number(value) < 1) {
    throw new Error(`${USAGE} (${name} must be a whole number of at least 1)`);
  }
  return Number(value);
}

function realTimer(ms, fn) {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
}

/**
 * Runs `command args` up to `attempts` times, each bounded by `limitMs`.
 * Resolves to the command's exit code (128 + n when a signal ended it), or
 * TIMED_OUT when every attempt passed the limit. Output goes through `log`;
 * GitHub Actions turns its ::warning:: and ::error:: lines into annotations.
 */
export async function boundedRun({
  command,
  args,
  limitMs,
  attempts,
  startTimer = realTimer,
  spawn = nodeSpawn,
  log = line => console.error(line),
  onSpawn = () => {},
  waitForGroupExit = groupGone,
}) {
  const shown = [command, ...args].join(' ');
  const seconds = limitMs / 1000;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    // Its own process group, so a hang is dumped and killed with everything it started.
    const child = spawn(command, args, { stdio: 'inherit', detached: true });
    onSpawn(child);
    const forward = signal => () => killGroup(child.pid, signal);
    const onTerm = forward('SIGTERM');
    const onInt = forward('SIGINT');
    process.on('SIGTERM', onTerm);
    process.on('SIGINT', onInt);
    let timedOut = false;
    let startError = null;
    const exited = new Promise(resolve => {
      // Spawning failed (ENOENT, EACCES): there is no process and no 'exit' event.
      child.on('error', e => {
        startError = e;
        resolve(NOT_STARTED);
      });
      child.on('exit', (code, signal) => resolve(code ?? 128 + (constants.signals[signal] ?? 0)));
    });
    const cancel = startTimer(limitMs, () => {
      timedOut = true;
      const last = attempt === attempts;
      log(
        `::${last ? 'error' : 'warning'}::bounded-run: \`${shown}\` did not finish within ` +
          `${seconds}s (attempt ${attempt} of ${attempts})` +
          (last ? '' : '; running it again') +
          '. Its processes, as they were:'
      );
      log(describeProcessGroup(child.pid));
      killGroup(child.pid, 'SIGKILL');
    });
    let code;
    try {
      code = await exited;
    } finally {
      cancel();
      process.off('SIGTERM', onTerm);
      process.off('SIGINT', onInt);
    }
    if (startError) {
      log(`::error::bounded-run: could not start \`${shown}\`: ${startError.message}`);
      return NOT_STARTED;
    }
    if (!timedOut) return code;
    if (!(await waitForGroupExit(child.pid))) {
      // Running the command again beside a survivor would share its files and locks.
      log(
        `::error::bounded-run: \`${shown}\`'s processes outlived SIGKILL; not running it again. ` +
          'They are now:'
      );
      log(describeProcessGroup(child.pid));
      return TIMED_OUT;
    }
  }
  log(
    `::error::bounded-run: gave up after ${attempts} attempt${attempts === 1 ? '' : 's'} of \`${shown}\``
  );
  return TIMED_OUT;
}

function killGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
  } catch {
    // ESRCH: the group is already gone.
  }
}

/**
 * Waits until no live process is left in the group (a killed one can take a
 * moment to die). Resolves false when one is still alive after about 5 s, as a
 * process in uninterruptible sleep (state D) can be; true otherwise, and true
 * where there is no /proc to look in.
 */
async function groupGone(pgid, { procRoot = '/proc' } = {}) {
  const alive = () => members(pgid, procRoot)?.some(m => m.state !== 'Z') ?? false;
  for (let i = 0; i < 100 && alive(); i++) {
    await new Promise(res => setTimeout(res, 50));
  }
  return !alive();
}

function readStat(procRoot, pid) {
  const stat = readFileSync(`${procRoot}/${pid}/stat`, 'utf8');
  const close = stat.lastIndexOf(')');
  const rest = stat.slice(close + 2).split(' ');
  return {
    comm: stat.slice(stat.indexOf('(') + 1, close),
    state: rest[0],
    ppid: rest[1],
    pgrp: Number(rest[2]),
  };
}

/** The processes in group `pgid`, or null where there is no /proc. */
function members(pgid, procRoot) {
  let entries;
  try {
    entries = readdirSync(procRoot);
  } catch {
    return null;
  }
  const found = [];
  for (const d of entries) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const s = readStat(procRoot, d);
      if (s.pgrp === pgid) found.push({ pid: Number(d), ...s });
    } catch {
      // It exited while we looked.
    }
  }
  return found.sort((a, b) => a.pid - b.pid);
}

function read(file) {
  try {
    return readFileSync(file, 'utf8').replace(/\0/g, ' ').trim();
  } catch {
    return '?';
  }
}

/**
 * Each process in group `pgid`: its command line and state, then each thread's
 * name, wait channel and current syscall (the first number in
 * /proc/<pid>/task/<tid>/syscall; "running" when it is in user space). In Node
 * the main thread runs the event loop: in a futex wait (syscall 202) it is stuck
 * on a lock in native code; in ep_poll (syscall 281) it is waiting for I/O or a
 * child. Node's worker threads sit in a futex wait whether or not anything is wrong.
 */
export function describeProcessGroup(pgid, { procRoot = '/proc' } = {}) {
  const procs = members(pgid, procRoot);
  if (procs === null) return `bounded-run: no /proc here (${procRoot}); no process dump`;
  if (procs.length === 0) return `bounded-run: no process in group ${pgid}`;
  const lines = [];
  for (const p of procs) {
    const base = `${procRoot}/${p.pid}`;
    lines.push(
      `pid ${p.pid} ppid ${p.ppid} (${p.comm}) State: ${p.state}  ${read(`${base}/cmdline`)}`
    );
    let tids = [];
    try {
      tids = readdirSync(`${base}/task`).sort((a, b) => a - b);
    } catch {
      // Gone, or not readable.
    }
    for (const tid of tids) {
      const t = `${base}/task/${tid}`;
      const syscall = read(`${t}/syscall`).split(' ')[0];
      lines.push(
        `  thread ${tid} (${read(`${t}/comm`)}) wchan=${read(`${t}/wchan`) || '-'} syscall=${syscall}`
      );
    }
  }
  return lines.join('\n');
}
