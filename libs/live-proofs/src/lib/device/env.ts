/**
 * HAR-138 and HAR-146, moved here by #952: the environment simdevice runs
 * with. DPS mode is the only mode: a Device is its own X.509 identity in a
 * state dir that `simdevice identity init` created. The child gets
 * `MEATGEEK_DPS_ID_SCOPE`, `MEATGEEK_DEVICE_ID`, `MEATGEEK_STATE_DIR` and,
 * when given, `MEATGEEK_DPS_ENDPOINT`, and no other Device's inputs.
 */

/** The four variables simdevice reads. */
const MEATGEEK_DPS_ENV = [
  'MEATGEEK_DPS_ID_SCOPE',
  'MEATGEEK_DPS_ENDPOINT',
  'MEATGEEK_DEVICE_ID',
  'MEATGEEK_STATE_DIR',
] as const;

/** A Device simdevice runs as: its DPS identity. */
export interface DeviceCredential {
  readonly idScope: string;
  readonly endpoint: string | undefined;
  readonly deviceId: string;
  readonly stateDir: string;
}

/**
 * The environment a simdevice child runs with: `base` (already stripped of
 * what no child may inherit, such as a bearer token), without any SIMDEVICE_*
 * or MEATGEEK_* variable of its own, plus the one Device's DPS variables.
 */
export function simDeviceEnv(
  base: Readonly<NodeJS.ProcessEnv>,
  credential: DeviceCredential
): NodeJS.ProcessEnv {
  const env = withoutDeviceInputs(base);
  env['MEATGEEK_DPS_ID_SCOPE'] = credential.idScope;
  env['MEATGEEK_DEVICE_ID'] = credential.deviceId;
  env['MEATGEEK_STATE_DIR'] = credential.stateDir;
  if (credential.endpoint !== undefined) env['MEATGEEK_DPS_ENDPOINT'] = credential.endpoint;
  return env;
}

/** A copy of `base` without any SIMDEVICE_* variable or the MEATGEEK_* DPS
 *  variables: no child inherits a Device input it was not handed. */
export function withoutDeviceInputs(base: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of Object.keys(env)) {
    if (name.startsWith('SIMDEVICE_')) delete env[name];
  }
  for (const name of MEATGEEK_DPS_ENV) delete env[name];
  return env;
}

/** Only `base`'s PATH and HOME. The web proof (#953) hands simdevice this as
 *  its base, so a reading run gets nothing of the job's environment but these
 *  and its Device's DPS variables; so does, #966, the command-line adapter for
 *  every simdevice it starts, as the iOS script's `env -i` did. */
export function pathAndHome(base: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  return { PATH: base['PATH'] ?? '', HOME: base['HOME'] ?? '' };
}

/** The environment `simdevice claim-code` runs with: only PATH and HOME. It
 *  reads one file, and needs no credential. */
export function claimCodeEnv(base: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  return pathAndHome(base);
}
