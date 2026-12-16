import { type DriverClock, realDriverClock } from './clock';
import { spawnProcess } from './spawn';

/**
 * #952: running a child (simdevice or a device script) through the spawn
 * seam, with a time limit, and reducing a simdevice run to what a proof may
 * see. Moved from the API acceptance runner.
 */

/** What a child process left behind: its exit, raw stdout and stderr (never
 *  logged as they are), and whether the time limit killed it. */
interface ChildOutcome {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly killedAfterMs?: number;
  readonly durationMs: number;
}

/** One simdevice run, as a proof sees it. */
export interface SimDeviceRun {
  /** The process exit code; `null` if it was killed (e.g. it ran too long). */
  readonly exitCode: number | null;
  /** One parsed value per stdout line that is JSON, in order. */
  readonly messages: readonly unknown[];
  /** How many non-empty stdout lines were not JSON. Their text is dropped. */
  readonly unparsedLines: number;
  /** The first non-empty stderr line, redacted. */
  readonly stderrFirstLine: string | undefined;
  /** HAR-142: the last non-empty stderr line, redacted. simdevice logs to
   *  stderr as it goes and writes its own failure line last, so this is the
   *  line that says why it failed. */
  readonly stderrLastLine?: string;
  /** Set when the runner killed it at its time limit: that limit, in ms. */
  readonly killedAfterMs?: number;
}

/**
 * Run `bin` with `args` and exactly `env`. A run still going after
 * `timeoutMs` on the clock is killed with SIGKILL and reports
 * `killedAfterMs`. `what` names it if it cannot be started.
 */
export function runProcess(
  what: string,
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  clock: DriverClock = realDriverClock
): Promise<ChildOutcome> {
  return new Promise((resolve, reject) => {
    const started = clock.now();
    const child = spawnProcess(bin, args, env);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    let killed = false;
    const cancelKill = clock.after(timeoutMs, () => {
      killed = true;
      child.kill('SIGKILL');
    });
    child.on('error', error => {
      cancelKill();
      const code = errnoCode(error);
      reject(new Error(`${what} could not be started${code ? ` (${code})` : ''}`));
    });
    child.on('close', exitCode => {
      cancelKill();
      resolve({
        exitCode,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        ...(killed && exitCode === null ? { killedAfterMs: timeoutMs } : {}),
        durationMs: Math.round(clock.now() - started),
      });
    });
  });
}

/** The `code` of a failed spawn (`ENOENT`), when it has one. */
export function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

/** The first non-empty line of `text`, trimmed. */
function firstLine(text: string): string | undefined {
  return text
    .split('\n')
    .find(line => line.trim() !== '')
    ?.trim();
}

/** The last non-empty line of `text`, trimmed. */
function lastLine(text: string): string | undefined {
  return text
    .split('\n')
    .filter(line => line.trim() !== '')
    .pop()
    ?.trim();
}

/** Run simdevice with `args`, reducing its output to a {@link SimDeviceRun};
 *  every stderr line it keeps passes through `redact`. */
export async function runSimDevice(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  options: {
    readonly redact: (line: string) => string;
    readonly timeoutMs: number;
    readonly clock?: DriverClock;
  }
): Promise<{ readonly run: SimDeviceRun; readonly durationMs: number }> {
  const outcome = await runProcess('simdevice', bin, args, env, options.timeoutMs, options.clock);
  const messages: unknown[] = [];
  let unparsedLines = 0;
  for (const line of outcome.stdout.split('\n')) {
    if (line.trim() === '') continue;
    try {
      messages.push(JSON.parse(line));
    } catch {
      unparsedLines += 1;
    }
  }
  const first = firstLine(outcome.stderr);
  const last = lastLine(outcome.stderr);
  return {
    run: {
      exitCode: outcome.exitCode,
      messages,
      unparsedLines,
      stderrFirstLine: first === undefined ? undefined : options.redact(first),
      ...(last === undefined ? {} : { stderrLastLine: options.redact(last) }),
      ...(outcome.killedAfterMs !== undefined ? { killedAfterMs: outcome.killedAfterMs } : {}),
    },
    durationMs: outcome.durationMs,
  };
}
