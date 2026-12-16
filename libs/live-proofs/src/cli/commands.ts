import { parseArgs } from 'util';

import { waitForFirstChartMinute } from '../lib/device/chart-minute';
import { readClaimCode } from '../lib/device/claim-code';
import type { DriverClock } from '../lib/device/clock';
import { syncTwin } from '../lib/device/enrol';
import { pathAndHome, simDeviceEnv } from '../lib/device/env';
import { maskClaimCodes } from '../lib/device/redact';
import { runSimDevice } from '../lib/device/run';
import { sendBurst } from '../lib/device/burst';
import { startSteadySender } from '../lib/device/sender';

/**
 * #966: the Device driver's command-line adapter, for the iOS live proof's
 * script (#954). One command per driver operation; each prints JSON lines on
 * stdout, and on failure a `device-driver: <command>: <why>` line on stderr
 * and a non-zero exit. It holds no logic of its own: the driver does.
 *
 *   device-driver claim-code --simdevice BIN --device-id ID --state-dir DIR
 *   device-driver sync-twin  --simdevice BIN --device-id ID --state-dir DIR --id-scope S [--dps-endpoint URL]
 *   device-driver burst      <the same> --count N --smoker F --step-ms MS --start RFC3339
 *   device-driver steady     <the same> --interval-ms MS --count N [--first-reading-cap-ms MS]
 *   device-driver chart-minute --claimed-at RFC3339   (waits, then {"op":"chart-minute","waitedMs":…,"firstMinute":…})
 *   device-driver redact     (stdin to one {"op":"redact","text":…} line per line, Claim Codes masked)
 *
 * `burst --start` is required: the caller picks the stamp, once its wait
 * past the Claim's minute is over (#891; `chart-minute` is that wait, and
 * prints the minute); the adapter never picks one.
 *
 * `steady` runs until SIGTERM or SIGINT: it then stops simdevice and exits 0
 * once simdevice has exited, or 1 when that cannot be confirmed.
 */

/** Exit codes. */
const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

/** What the adapter reads from and writes to; `main.ts` owns the real ones. */
export interface CliIo {
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly clock: DriverClock;
  /** Write one line to stdout / stderr. */
  out(line: string): void;
  err(line: string): void;
  /** All of stdin, for `redact`. */
  readStdin(): Promise<string>;
  /** Call `stop` on every SIGTERM or SIGINT, and when stdout breaks; a later
   *  signal or write must not end the process while a stop waits for
   *  simdevice. */
  onStopSignal(stop: () => void): void;
}

class UsageError extends Error {}

const DEVICE_OPTIONS = {
  simdevice: { type: 'string' },
  'device-id': { type: 'string' },
  'state-dir': { type: 'string' },
  'id-scope': { type: 'string' },
  'dps-endpoint': { type: 'string' },
} as const;

const OPTIONS = {
  ...DEVICE_OPTIONS,
  count: { type: 'string' },
  smoker: { type: 'string' },
  'step-ms': { type: 'string' },
  start: { type: 'string' },
  'interval-ms': { type: 'string' },
  'first-reading-cap-ms': { type: 'string' },
  'claimed-at': { type: 'string' },
} as const;

/** An RFC 3339 date-time: date, time, optional fraction, and a zone. */
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i;

/** How long `steady` waits for its first Reading when not told. */
const FIRST_READING_CAP_MS = 60_000;

type Values = Partial<Record<keyof typeof OPTIONS, string>>;

function required(values: Values, name: keyof typeof OPTIONS): string {
  const value = values[name];
  if (value === undefined || value === '') throw new UsageError(`--${name} is required`);
  return value;
}

function number(values: Values, name: keyof typeof OPTIONS, fallback?: number): number {
  const text = values[name];
  if (text === undefined && fallback !== undefined) return fallback;
  const value = Number(required(values, name));
  if (!Number.isFinite(value)) throw new UsageError(`--${name} must be a number`);
  return value;
}

/** The Device a command drives, and simdevice's environment for it. */
function device(values: Values, io: CliIo) {
  const bin = required(values, 'simdevice');
  const deviceId = required(values, 'device-id');
  const stateDir = required(values, 'state-dir');
  const env = () =>
    simDeviceEnv(pathAndHome(io.env), {
      idScope: required(values, 'id-scope'),
      endpoint: values['dps-endpoint'],
      deviceId,
      stateDir,
    });
  return { bin, deviceId, stateDir, env };
}

/** Run one command; resolves with the process's exit code. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  const json = (line: Record<string, unknown>) => io.out(JSON.stringify({ op: command, ...line }));
  try {
    const { values } = parseArgs({ args: [...rest], options: OPTIONS, strict: true });
    switch (command) {
      case 'redact': {
        const text = await io.readStdin();
        const lines = text.split('\n');
        if (lines[lines.length - 1] === '') lines.pop();
        for (const line of lines) json({ text: maskClaimCodes(line) });
        return EXIT_OK;
      }
      case 'claim-code': {
        const d = device(values, io);
        json({ ...(await readClaimCode(d.bin, d.stateDir, io.clock)) });
        return EXIT_OK;
      }
      case 'sync-twin': {
        const d = device(values, io);
        const env = d.env();
        const run = await syncTwin({
          deviceId: d.deviceId,
          clock: io.clock,
          run: async (args, timeoutMs) =>
            (
              await runSimDevice(d.bin, args, env, {
                redact: maskClaimCodes,
                timeoutMs: timeoutMs ?? 120_000,
                clock: io.clock,
              })
            ).run,
        });
        json({ deviceId: d.deviceId, exitCode: run.exitCode });
        return EXIT_OK;
      }
      case 'burst': {
        const d = device(values, io);
        const sent = await sendBurst({
          bin: d.bin,
          env: d.env(),
          deviceId: d.deviceId,
          count: number(values, 'count'),
          smokerF: number(values, 'smoker'),
          start: required(values, 'start'),
          stepMs: number(values, 'step-ms'),
          clock: io.clock,
        });
        json({ deviceId: d.deviceId, ...sent });
        return EXIT_OK;
      }
      case 'steady':
        return await steady(values, io, json);
      case 'chart-minute': {
        const text = required(values, 'claimed-at');
        // RFC 3339 only, zone included: `Date.parse` alone takes "1" or a
        // zoneless time (read as local time, hours off on a Mac outside UTC).
        const claimedAt = RFC3339.test(text) ? Date.parse(text) : NaN;
        if (!Number.isFinite(claimedAt)) {
          throw new UsageError(
            `--claimed-at must be an RFC 3339 time, not ${JSON.stringify(text)}`
          );
        }
        const { waitedMs, firstMinute } = await waitForFirstChartMinute({
          claimedAt,
          clock: io.clock,
        });
        json({ waitedMs, firstMinute: new Date(firstMinute).toISOString() });
        return EXIT_OK;
      }
      default:
        throw new UsageError(
          `unknown command ${JSON.stringify(command ?? '')}; one of claim-code, sync-twin, burst, steady, chart-minute, redact`
        );
    }
  } catch (error) {
    const usage = error instanceof UsageError || errorCode(error)?.startsWith('ERR_PARSE_ARGS');
    const message = error instanceof Error ? error.message : String(error);
    io.err(`device-driver: ${command ?? '(no command)'}: ${maskClaimCodes(message)}`);
    return usage ? EXIT_USAGE : EXIT_FAILED;
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

/** `steady`: start the sender, say when it is sending, and stop it on a
 *  stop signal. */
async function steady(
  values: Values,
  io: CliIo,
  json: (line: Record<string, unknown>) => void
): Promise<number> {
  const d = device(values, io);
  const intervalMs = number(values, 'interval-ms');
  const count = number(values, 'count');
  const capMs = number(values, 'first-reading-cap-ms', FIRST_READING_CAP_MS);
  const sender = startSteadySender({
    bin: d.bin,
    env: d.env(),
    deviceId: d.deviceId,
    intervalMs,
    count,
    clock: io.clock,
  });
  json({ event: 'started', deviceId: d.deviceId, pid: sender.pid });

  let stopAsked = false;
  const why = await new Promise<{ readonly kind: 'stop' | 'exited' | 'failed'; error?: Error }>(
    resolve => {
      io.onStopSignal(() => {
        stopAsked = true;
        resolve({ kind: 'stop' });
      });
      void sender.exited.then(() => resolve({ kind: 'exited' }));
      sender.firstReading(capMs).then(
        sent => {
          if (!stopAsked) json({ event: 'sending', deviceId: d.deviceId, ...sent });
        },
        (error: unknown) =>
          resolve({
            kind: 'failed',
            error: error instanceof Error ? error : new Error(String(error)),
          })
      );
    }
  );

  if (why.kind === 'exited') {
    const ended = await sender.exited;
    json({
      event: 'exited',
      deviceId: d.deviceId,
      pid: sender.pid,
      code: ended.code,
      ...ended.sent,
    });
    throw new Error(
      `simdevice (pid ${sender.pid ?? 'none'}) exited ${ended.code ?? ended.signal ?? '(not started)'} ` +
        `before it was stopped${ended.said ? `: ${ended.said}` : ''}`
    );
  }
  // A stop signal, or no first Reading in time: either way simdevice stops
  // here, and this process exits only once it has.
  const sent = await sender.stop();
  json({ event: 'stopped', deviceId: d.deviceId, pid: sender.pid, ...sent });
  if (why.kind === 'failed' && why.error) throw why.error;
  return EXIT_OK;
}
