/**
 * HAR-138 (goal HAR-130) — how the runner hands `simdevice` a device. HAR-146:
 * DPS mode is the only mode. A device is its own X.509 identity in a state dir
 * that `simdevice identity init` created and the device's certificate is
 * enrolled for. The child gets `MEATGEEK_DPS_ID_SCOPE`, `MEATGEEK_DEVICE_ID`,
 * `MEATGEEK_STATE_DIR` and, when given, `MEATGEEK_DPS_ENDPOINT`.
 *
 * {@link deviceCredential} reads one device's inputs. #952: the child's
 * environment is built by the Device driver (`simDeviceEnv` in
 * `@meatgeekv2/live-proofs`). Error messages name variables, never their
 * values.
 */

import type { DeviceCredential } from '@meatgeekv2/live-proofs';

/** The DPS ID scope every device uses. */
export const DPS_ID_SCOPE_ENV = 'ACCEPTANCE_DPS_ID_SCOPE';
/** Optional; simdevice defaults to `global.azure-devices-provisioning.net`. */
export const DPS_ENDPOINT_ENV = 'ACCEPTANCE_DPS_ENDPOINT';

/** HAR-140: the DPS service host (`<dps>.azure-devices-provisioning.net`) and
 *  the IoT hub host the device scripts name the services by. CI's identity
 *  holds data-plane roles only, so the scripts cannot look either up in ARM. */
export const DPS_HOST_ENV = 'ACCEPTANCE_DPS_HOST';
export const IOT_HUB_HOST_ENV = 'ACCEPTANCE_IOT_HUB_HOST';

/** The runner inputs that name one device. */
export interface DeviceInputs {
  /** How a message names it, e.g. `the simulated device`. */
  readonly device: string;
  readonly idVariable: string;
  readonly stateDirVariable: string;
}

export const SIM_DEVICE_INPUTS: DeviceInputs = {
  device: 'the simulated device',
  idVariable: 'ACCEPTANCE_SIM_DEVICE_ID',
  stateDirVariable: 'ACCEPTANCE_SIM_STATE_DIR',
};

export const CHART_DEVICE_INPUTS: DeviceInputs = {
  device: 'the chart device',
  idVariable: 'ACCEPTANCE_CHART_DEVICE_ID',
  stateDirVariable: 'ACCEPTANCE_CHART_STATE_DIR',
};

type Env = Readonly<Record<string, string | undefined>>;

const valueOf = (env: Env, name: string): string => env[name]?.trim() ?? '';

/**
 * The credential of `inputs`' device, or undefined when its state dir is not
 * set. The ID scope, device id and state dir are read but not checked here;
 * the caller's required-input rules cover them.
 */
export function deviceCredential(env: Env, inputs: DeviceInputs): DeviceCredential | undefined {
  const stateDir = valueOf(env, inputs.stateDirVariable);
  if (stateDir === '') return undefined;
  const endpoint = valueOf(env, DPS_ENDPOINT_ENV);
  return {
    idScope: valueOf(env, DPS_ID_SCOPE_ENV),
    endpoint: endpoint === '' ? undefined : endpoint,
    deviceId: valueOf(env, inputs.idVariable),
    stateDir,
  };
}
