import { type DriverClock, realDriverClock } from './clock';
import { describeRun } from './enrol';
import { DeviceDriverError } from './error';
import { maskClaimCodes } from './redact';
import { runSimDevice } from './run';
import { reportOf, type SentReport } from './sent';

/**
 * #966: the burst: `count` Readings at one smoker temperature, stamped from
 * `start` and `stepMs` apart, sent as fast as simdevice sends (#879). One
 * Device id holds one IoT Hub connection, so a caller stops its steady sender
 * first.
 */

/** A burst still running after this long is killed. Five Readings take a
 *  second or two; the rest is connecting. */
const BURST_KILL_MS = 120_000;

/**
 * Run `<bin> --count <count> --smoker <smokerF> --start <start> --step <stepMs>ms`
 * with exactly `env`, and report what it sent. Fails with a
 * {@link DeviceDriverError} naming the Device and the last thing simdevice
 * said when it does not exit 0, or when it reports a count other than `count`.
 */
export async function sendBurst(options: {
  readonly bin: string;
  readonly env: NodeJS.ProcessEnv;
  readonly deviceId: string;
  readonly count: number;
  readonly smokerF: number;
  /** RFC 3339: the first Reading's timestamp. */
  readonly start: string;
  readonly stepMs: number;
  readonly clock?: DriverClock;
}): Promise<SentReport> {
  const args = [
    '--count',
    String(options.count),
    '--smoker',
    String(options.smokerF),
    '--start',
    options.start,
    '--step',
    `${options.stepMs}ms`,
  ];
  const { run } = await runSimDevice(options.bin, args, options.env, {
    redact: maskClaimCodes,
    timeoutMs: BURST_KILL_MS,
    clock: options.clock ?? realDriverClock,
  });
  const what = `simdevice burst of ${options.count} Readings as ${options.deviceId}`;
  if (run.exitCode !== 0) throw new DeviceDriverError(`${what} ${describeRun(run)}`);
  const sent = reportOf(run.messages);
  if (sent.count !== options.count) {
    throw new DeviceDriverError(`${what} exited 0 but reported ${sent.count} Readings`);
  }
  return sent;
}
