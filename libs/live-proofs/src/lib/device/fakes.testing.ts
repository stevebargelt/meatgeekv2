import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

import type { DriverClock } from './clock';
import { type ChildProcess, setSpawn } from './spawn';

/**
 * #952, shared by #966: the Device driver's test fakes. A fake clock, and a
 * fake simdevice installed at the spawn seam. Nothing is spawned and nothing
 * waits on real time.
 */

/** A fake clock: `sleep` moves the time on at once; `after` fires when the
 *  time reaches it (`advance`). */
export function fakeClock() {
  const sleeps: number[] = [];
  const timers: { at: number; fire: () => void; live: boolean }[] = [];
  const c = {
    time: 0,
    sleeps,
    now: () => c.time,
    sleep: (ms: number) => {
      c.sleeps.push(ms);
      c.time += ms;
      return Promise.resolve();
    },
    after: (ms: number, fire: () => void) => {
      const timer = { at: c.time + ms, fire, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    advance: (ms: number) => {
      c.time += ms;
      for (const timer of timers) {
        if (timer.live && timer.at <= c.time) {
          timer.live = false;
          timer.fire();
        }
      }
    },
    armed: () => timers.filter(t => t.live).length,
  };
  return c satisfies DriverClock;
}

/** What one fake simdevice run does: print, exit, and optionally take time. */
export interface FakeRun {
  readonly stdout?: string;
  readonly stderr?: string;
  /** Exit code; `null` is a run killed from outside (no exit code); `'hang'`
   *  never exits until killed. */
  readonly exit: number | null | 'hang';
  readonly takesMs?: number;
}

/** Install a fake simdevice at the spawn seam. `answer` decides each run. */
export function fakeSimDevice(
  answer: (args: readonly string[]) => FakeRun,
  clock?: ReturnType<typeof fakeClock>
) {
  const runs: { args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const restore = setSpawn((_bin, args, env) => {
    runs.push({ args, env });
    const child = new FakeChild();
    const plan = answer(args);
    let closed = false;
    const close = (code: number | null) => {
      if (closed) return;
      closed = true;
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', code));
    };
    child.kill = () => {
      close(null);
      return true;
    };
    setImmediate(() => {
      if (plan.stdout) child.stdout.write(plan.stdout);
      if (plan.stderr) child.stderr.write(plan.stderr);
      clock?.advance(plan.takesMs ?? 0);
      if (plan.exit !== 'hang') close(plan.exit);
    });
    if (!isChildProcess(child)) throw new Error('the fake child is not an EventEmitter');
    return child;
  });
  return { runs, restore };
}

/** A fake simdevice process: a pid, piped stdout and stderr, and a kill. */
export class FakeChild extends EventEmitter {
  pid: number | undefined = 4242;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  kill: (signal?: string) => boolean = () => false;
}

/** The fake has every part of a child the driver uses. */
export function isChildProcess(child: unknown): child is ChildProcess {
  return child instanceof FakeChild;
}

/** The error `promise` rejects with. */
export async function failureOf(promise: Promise<unknown>): Promise<Error> {
  const outcome = await promise.then(
    () => undefined,
    (error: unknown) => error
  );
  if (!(outcome instanceof Error)) throw new Error('expected a rejection with an Error');
  return outcome;
}
