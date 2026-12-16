import { type DriverClock, realDriverClock } from './clock';
import { DeviceDriverError } from './error';
import { describeExit, type SimDeviceExit, startSimDevice } from './start';

/**
 * #953, from the web proof's dropped connection (#878): the dip, a short run
 * of Readings at a Smoker Probe value no other Reading of a proof reaches, so
 * a chart shows it only through them.
 *
 * The Readings are stamped from `fromMs` (a proof passes the moment its
 * connection dropped) 500 ms apart and sent 200 ms apart, so they fall inside
 * the down window and are never long ahead of the proof's clock.
 */

/** The dip's Smoker Probe value (°F). The web proof's other Readings are 300.0
 *  to 399.9 °F. */
export const DIP_SMOKER_F = 150;

/** simdevice's arguments for `count` dip Readings stamped from `fromMs`. */
function dipArgs(fromMs: number, count: number): string[] {
  return [
    '--count',
    String(count),
    '--interval',
    '200ms',
    '--smoker',
    String(DIP_SMOKER_F),
    '--start',
    new Date(fromMs).toISOString(),
    '--step',
    '500ms',
  ];
}

/**
 * Send `count` dip Readings as the Device, stamped from `fromMs`, and report
 * what was sent. A run still going `timeoutMs` after it started is killed.
 * Throws a {@link DeviceDriverError}, naming the Device and the last thing
 * simdevice said, when the run does not exit 0.
 */
export async function sendDip(options: {
  readonly bin: string;
  readonly deviceId: string;
  /** simdevice's whole environment (see `simDeviceEnv`). */
  readonly env: NodeJS.ProcessEnv;
  readonly fromMs: number;
  readonly count: number;
  readonly timeoutMs: number;
  readonly clock?: DriverClock;
}): Promise<SimDeviceExit> {
  const clock = options.clock ?? realDriverClock;
  const run = startSimDevice(options.bin, dipArgs(options.fromMs, options.count), options.env);
  let killed = false;
  const cancelKill = clock.after(options.timeoutMs, () => {
    killed = true;
    run.kill();
  });
  const exit = await run.exit.finally(cancelKill);
  if (exit.code !== 0) {
    const limit = killed ? ` (killed at its ${options.timeoutMs} ms limit)` : '';
    throw new DeviceDriverError(
      `sending the dip as ${options.deviceId}: ${describeExit(exit)}${limit}; ` +
        `it reported ${exit.count} of ${options.count} Readings sent`
    );
  }
  return exit;
}
