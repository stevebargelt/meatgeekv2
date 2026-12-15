import { join } from 'path';

import { poll } from '../poll';
import { type DriverClock, realDriverClock } from './clock';
import type { SimDeviceRun } from './run';

/**
 * #952: enrolling a Device and syncing its twin, the way the owner's Pi is
 * enrolled (HAR-140), for every live proof.
 *
 * The driver runs simdevice through the caller's `run`, so the caller keeps
 * its own log of each run (the acceptance runner's EXEC lines); `run` starts
 * the process through the spawn seam. Registering the certificate with DPS is
 * the caller's `enrolCertificate`: the proofs do it differently (a device
 * script as the job's `az` login, or not at all for a standing Device).
 *
 * The twin sync waits by time through the bounded poll (#949), up to
 * {@link ENROLMENT_CAP_MS} (#925: DPS took 2 m 09 s to assign, and a count of
 * status checks gave up 2 s before it). Each look is one
 * `simdevice --twin --count 0 --timeout 6m`, whose own provisioning also waits
 * by time; a look that fails before the cap is followed, a pace later, by
 * another.
 */

/** #925: how long enrolment may go on trying to sync the twin. */
export const ENROLMENT_CAP_MS = 5 * 60_000;

/** The wait between a failed twin sync and the next. */
const ENROLMENT_PACE_MS = 10_000;

/** simdevice's own limit on registering and syncing its twin. */
const TWIN_SYNC_TIMEOUT = '6m';

/** One twin sync is killed this long after it starts: simdevice's own 6 min,
 *  plus 30 s for it to give up and exit. */
const TWIN_SYNC_KILL_MS = 390_000;

/**
 * Where `simdevice identity init` writes the Device's certificate, relative to
 * its state dir: `<state dir>/identity/device.crt`. These are the data-pusher's
 * `identity.DirName` and `identity.CertFile`
 * (apps/data-pusher/internal/identity/identity.go); the API acceptance suite's
 * enrolment.spec.ts reads that file and fails if they drift apart.
 */
export const IDENTITY_DIR = 'identity';
export const CERT_FILE = 'device.crt';

/** The certificate path of the Device whose state dir is `stateDir`. */
export function certificatePath(stateDir: string): string {
  return join(stateDir, IDENTITY_DIR, CERT_FILE);
}

/** Runs simdevice as the Device with `args`, killing it after `timeoutMs`
 *  (the caller's default when undefined). */
export type RunSimDevice = (
  args: readonly string[],
  timeoutMs: number | undefined
) => Promise<SimDeviceRun>;

/** A driver step that failed: it names the step, the Device and the last
 *  thing simdevice said. */
class DeviceDriverError extends Error {
  override name = 'DeviceDriverError';
}

/** How a run ended, and the last thing simdevice said. */
function describeRun(run: SimDeviceRun): string {
  const ended =
    run.killedAfterMs !== undefined
      ? `did not exit within its ${run.killedAfterMs} ms limit and was killed`
      : `exited ${run.exitCode ?? '(killed)'}, expected 0`;
  const said = run.stderrLastLine ?? run.stderrFirstLine;
  return said ? `${ended}: ${said}` : ended;
}

/**
 * `simdevice --twin --count 0 --timeout 6m` until one exits 0, for up to
 * {@link ENROLMENT_CAP_MS}: the Device registers through DPS (which creates
 * its hub identity), syncs its twin, mints a Claim Code when it needs one, and
 * sends no Reading. Throws a {@link DeviceDriverError} at the cap, naming the
 * Device and how the last sync ended.
 */
export async function syncTwin(options: {
  readonly deviceId: string;
  readonly run: RunSimDevice;
  readonly clock?: DriverClock;
}): Promise<SimDeviceRun> {
  return poll({
    awaiting: `simdevice --twin --count 0 for ${options.deviceId}`,
    look: () =>
      options.run(['--twin', '--count', '0', '--timeout', TWIN_SYNC_TIMEOUT], TWIN_SYNC_KILL_MS),
    done: run => run.exitCode === 0,
    capMs: ENROLMENT_CAP_MS,
    paceMs: ENROLMENT_PACE_MS,
    render: describeRun,
    clock: options.clock ?? realDriverClock,
    fail: message => new DeviceDriverError(message),
  });
}

/**
 * Enrol a Device, in this order:
 *
 *   1. `simdevice identity init --device-id <id> --state-dir <dir>`: the
 *      Device makes its key and writes its certificate
 *      ({@link certificatePath});
 *   2. `enrolCertificate(<certificate path>)`: the caller registers it with
 *      DPS, and throws if it could not;
 *   3. {@link syncTwin}.
 */
export async function enrolDevice(options: {
  readonly deviceId: string;
  readonly stateDir: string;
  readonly run: RunSimDevice;
  readonly enrolCertificate: (certificate: string) => Promise<void>;
  readonly clock?: DriverClock;
}): Promise<SimDeviceRun> {
  const { deviceId, stateDir, run } = options;
  const init = await run(
    ['identity', 'init', '--device-id', deviceId, '--state-dir', stateDir],
    undefined
  );
  if (init.exitCode !== 0) {
    throw new DeviceDriverError(`simdevice identity init for ${deviceId} ${describeRun(init)}`);
  }
  await options.enrolCertificate(certificatePath(stateDir));
  return syncTwin(options);
}
