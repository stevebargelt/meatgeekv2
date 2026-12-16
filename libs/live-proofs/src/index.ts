export { poll, pollFor } from './lib/poll';
export type { PollClock } from './lib/poll';

// #952: the Device driver.
export { realSpawn, setSpawn } from './lib/device/spawn';
export type { ChildProcess, Spawn } from './lib/device/spawn';
export type { DriverClock } from './lib/device/clock';
export { maskClaimCodes } from './lib/device/redact';
export { simDeviceEnv, withoutDeviceInputs } from './lib/device/env';
export type { DeviceCredential } from './lib/device/env';
export { runProcess, runSimDevice } from './lib/device/run';
export type { SimDeviceRun } from './lib/device/run';
export { readClaimCode } from './lib/device/claim-code';
export type { ClaimCodeLine, NoClaimYet } from './lib/device/claim-code';
export {
  CERT_FILE,
  certificatePath,
  enrolDevice,
  IDENTITY_DIR,
  syncTwin,
} from './lib/device/enrol';
