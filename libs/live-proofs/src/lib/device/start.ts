import { createInterface } from 'readline';

import { errnoCode } from './run';
import { maskClaimCodes } from './redact';
import { spawnProcess } from './spawn';

/**
 * #953, moved from the web proof's simdevice helpers: a simdevice run a proof
 * watches while it goes. The run starts through the spawn seam; it resolves
 * `first` with the first Reading IoT Hub accepted, so a proof can race it
 * against the page, and `exit` with what was sent.
 *
 * Nothing simdevice writes is passed on raw. Of each stdout line only the
 * Reading's three fields are read; of stderr, the first and last lines,
 * Claim Codes redacted.
 */

/** One stdout line of simdevice: a Reading IoT Hub accepted. */
interface SentLine {
  readonly deviceId: string;
  /** The payload's timestamp, stamped just before the send. */
  readonly timestamp: string;
  readonly sentAt: string;
}

/** What a run sent, and how it ended. */
export interface SimDeviceExit {
  /** The exit code; `null` when it was killed or could not start. */
  readonly code: number | null;
  /** How many Readings it reported sent (stdout lines). */
  readonly count: number;
  /** The first and last sent Readings' timestamps, when it sent any. */
  readonly firstTimestamp?: string;
  readonly lastTimestamp?: string;
  /** stderr's first and last non-empty lines, redacted, each at most 300 characters. */
  readonly stderrFirstLine: string;
  readonly stderrLastLine: string;
}

export interface StartedSimDevice {
  /** Resolves with the first Reading sent; rejects if simdevice exits first. */
  readonly first: Promise<SentLine>;
  readonly exit: Promise<SimDeviceExit>;
  /** Stops a run that is still going (SIGKILL). */
  kill(): void;
}

const STDERR_LINE_LIMIT = 300;

function sentLine(text: string): SentLine | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const line: Record<string, unknown> = Object.fromEntries(Object.entries(parsed));
  return {
    deviceId: String(line['deviceId'] ?? ''),
    timestamp: String(line['timestamp'] ?? ''),
    sentAt: String(line['sentAt'] ?? ''),
  };
}

/** The sentence a failed or killed run's error ends with. */
export function describeExit(exit: SimDeviceExit): string {
  const said = exit.stderrLastLine || exit.stderrFirstLine;
  return `simdevice exited ${exit.code ?? '(killed)'}${said ? `: ${said}` : ''}`;
}

/** Start simdevice with `args` and exactly `env` (see `simDeviceEnv`). */
export function startSimDevice(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv
): StartedSimDevice {
  const child = spawnProcess(bin, args, env);

  let count = 0;
  let firstTimestamp: string | undefined;
  let lastTimestamp: string | undefined;
  let stderrFirstLine = '';
  let stderrLastLine = '';
  let closed = false;
  let resolveFirst: (line: SentLine) => void = () => undefined;
  let rejectFirst: (error: Error) => void = () => undefined;
  const first = new Promise<SentLine>((resolve, reject) => {
    resolveFirst = resolve;
    rejectFirst = reject;
  });
  // Nobody may await `first` (a step that failed earlier): never unhandled.
  first.catch(() => undefined);

  createInterface({ input: child.stdout }).on('line', text => {
    if (text.trim() === '') return;
    count += 1;
    const sent = sentLine(text);
    if (sent !== undefined) {
      firstTimestamp ??= sent.timestamp;
      lastTimestamp = sent.timestamp;
    }
    if (count !== 1) return;
    if (sent === undefined) {
      rejectFirst(new Error('simdevice printed a first line that is not JSON'));
    } else {
      resolveFirst(sent);
    }
  });
  createInterface({ input: child.stderr }).on('line', text => {
    if (text.trim() === '') return;
    const line = maskClaimCodes(text.trim()).slice(0, STDERR_LINE_LIMIT);
    if (!stderrFirstLine) stderrFirstLine = line;
    stderrLastLine = line;
  });

  const report = (code: number | null): SimDeviceExit => ({
    code,
    count,
    ...(firstTimestamp !== undefined ? { firstTimestamp } : {}),
    ...(lastTimestamp !== undefined ? { lastTimestamp } : {}),
    stderrFirstLine,
    stderrLastLine,
  });
  const exit = new Promise<SimDeviceExit>(resolve => {
    child.on('error', error => {
      closed = true;
      const errno = errnoCode(error);
      stderrFirstLine ||= `simdevice could not be started${errno ? ` (${errno})` : ''}`;
      stderrLastLine ||= stderrFirstLine;
      resolve(report(null));
    });
    child.on('close', code => {
      closed = true;
      resolve(report(code));
    });
  });
  void exit.then(result =>
    rejectFirst(new Error(`${describeExit(result)}, before sending a Reading`))
  );

  return {
    first,
    exit,
    kill: () => {
      if (!closed) child.kill('SIGKILL');
    },
  };
}
