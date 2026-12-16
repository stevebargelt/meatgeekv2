import { type DriverClock, realDriverClock } from './clock';
import { DeviceDriverError } from './error';
import { maskClaimCodes } from './redact';
import { errnoCode } from './run';
import { reportOf, type SentReport } from './sent';
import { spawnProcess } from './spawn';

/**
 * #966: the steady sender, a Reading every interval for as long as a proof
 * needs, as a handle on simdevice's own process.
 *
 * #935: the iOS proof's bash sender killed a wrapper subshell, and the
 * simdevice under it went on sending for the rest of the run. Here simdevice
 * is the child itself (the spawn seam starts the binary, never a shell), and
 * {@link SteadySender.stop} resolves only once that child has exited and its
 * output is closed. A stop that cannot confirm the exit within
 * {@link STOP_BOUND_MS} fails, naming the process.
 */

/** How long a stop waits for simdevice to exit after SIGTERM. simdevice
 *  cancels its send on SIGTERM and exits at once; this is room for a send
 *  in flight. */
export const STOP_BOUND_MS = 10_000;

/** How simdevice ended. */
interface SenderExit {
  /** Its exit code; `null` when a signal ended it or it never started. */
  readonly code: number | null;
  readonly signal: string | null;
  /** Whether it ended because {@link SteadySender.stop} asked it to. */
  readonly stopped: boolean;
  /** The last non-empty line it wrote to stderr, redacted; or why it could
   *  not be started. */
  readonly said?: string;
  readonly sent: SentReport;
}

/** A running steady sender. */
export interface SteadySender {
  /** simdevice's own pid; undefined if it could not be started. */
  readonly pid: number | undefined;
  /** What it has sent so far. */
  sent(): SentReport;
  /** Resolves once a Reading has been sent. Fails if simdevice exits first,
   *  or none is sent within `capMs` on the clock. */
  firstReading(capMs: number): Promise<SentReport>;
  /** Resolves when simdevice has exited, whether stopped or on its own. */
  readonly exited: Promise<SenderExit>;
  /**
   * Stop sending: SIGTERM to simdevice, then resolve with what it sent once
   * it has exited. Fails with a {@link DeviceDriverError} naming the process
   * if it has not exited {@link STOP_BOUND_MS} after the signal (it is then
   * sent SIGKILL, but the stop still fails: the exit was not seen).
   */
  stop(): Promise<SentReport>;
}

/** Start `<bin> --count <count> --interval <intervalMs>ms` with exactly
 *  `env` (see `simDeviceEnv`), as `deviceId`. */
export function startSteadySender(options: {
  readonly bin: string;
  readonly env: NodeJS.ProcessEnv;
  readonly deviceId: string;
  readonly intervalMs: number;
  readonly count: number;
  readonly clock?: DriverClock;
}): SteadySender {
  const { deviceId } = options;
  const clock = options.clock ?? realDriverClock;
  const child = spawnProcess(
    options.bin,
    ['--count', String(options.count), '--interval', `${options.intervalMs}ms`],
    options.env
  );
  const pid = child.pid;
  const name = `simdevice (pid ${pid ?? 'none'}) sending as ${deviceId}`;

  const values: unknown[] = [];
  let partial = '';
  let lastStderr: string | undefined;
  let stderrPartial = '';
  let exit: SenderExit | undefined;
  let stopRequested = false;
  const readingWaiters: (() => void)[] = [];
  const exitWaiters: ((exit: SenderExit) => void)[] = [];

  const sent = () => reportOf(values);

  child.stdout.on('data', (chunk: Buffer) => {
    const lines = (partial + chunk.toString('utf8')).split('\n');
    partial = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim() === '') continue;
      try {
        values.push(JSON.parse(line));
      } catch {
        // Not a JSON line: not a Reading, and its text is not kept.
      }
    }
    if (sent().count > 0) readingWaiters.splice(0).forEach(wake => wake());
  });
  child.stderr.on('data', (chunk: Buffer) => {
    const lines = (stderrPartial + chunk.toString('utf8')).split('\n');
    stderrPartial = lines.pop() ?? '';
    const said = lines.filter(line => line.trim() !== '').pop();
    if (said !== undefined) lastStderr = maskClaimCodes(said.trim());
  });

  const finish = (code: number | null, signal: string | null, said?: string) => {
    if (exit) return;
    if (stderrPartial.trim() !== '') lastStderr = maskClaimCodes(stderrPartial.trim());
    const last = said ?? lastStderr;
    exit = {
      code,
      signal,
      stopped: stopRequested,
      ...(last === undefined ? {} : { said: last }),
      sent: sent(),
    };
    const ended = exit;
    exitWaiters.splice(0).forEach(wake => wake(ended));
  };
  // 'close': the process has exited and its output is closed, so every
  // Reading it printed has been counted.
  child.on('close', (code: number | null, signal: string | null) => finish(code, signal));
  child.on('error', error => {
    if (pid !== undefined) return;
    const code = errnoCode(error);
    finish(null, null, `could not be started${code ? ` (${code})` : ''}`);
  });

  const exited = new Promise<SenderExit>(resolve => {
    exitWaiters.push(resolve);
  });

  const describeExit = (ended: SenderExit) => {
    const how =
      ended.code === null && ended.signal === null
        ? (ended.said ?? 'ended')
        : `exited ${ended.code ?? ended.signal}`;
    return ended.said && how !== ended.said ? `${how}: ${ended.said}` : how;
  };

  const firstReading = (capMs: number) =>
    new Promise<SentReport>((resolve, reject) => {
      if (sent().count > 0) {
        resolve(sent());
        return;
      }
      if (exit) {
        reject(new DeviceDriverError(`${name} ${describeExit(exit)} before sending a Reading`));
        return;
      }
      let settled = false;
      const cancel = clock.after(capMs, () => {
        if (settled) return;
        settled = true;
        reject(new DeviceDriverError(`${name} sent no Reading within ${capMs / 1000} s`));
      });
      readingWaiters.push(() => {
        if (settled) return;
        settled = true;
        cancel();
        resolve(sent());
      });
      exitWaiters.push(ended => {
        if (settled) return;
        settled = true;
        cancel();
        reject(new DeviceDriverError(`${name} ${describeExit(ended)} before sending a Reading`));
      });
    });

  let stopping: Promise<SentReport> | undefined;
  const stop = () => {
    stopping ??= new Promise<SentReport>((resolve, reject) => {
      if (exit) {
        resolve(exit.sent);
        return;
      }
      stopRequested = true;
      let settled = false;
      const cancel = clock.after(STOP_BOUND_MS, () => {
        if (settled) return;
        settled = true;
        child.kill('SIGKILL');
        reject(
          new DeviceDriverError(
            `${name} did not exit within ${STOP_BOUND_MS / 1000} s of SIGTERM; ` +
              `it may still be sending (#935). It had sent ${sent().count} Readings`
          )
        );
      });
      exitWaiters.push(ended => {
        if (settled) return;
        settled = true;
        cancel();
        resolve(ended.sent);
      });
      child.kill('SIGTERM');
    });
    return stopping;
  };

  return { pid, sent, firstReading, exited, stop };
}
