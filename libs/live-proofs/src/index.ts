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

// #953: the web proof's operations.
export { pathAndHome } from './lib/device/env';
export { describeExit, startSimDevice } from './lib/device/start';
export type { SimDeviceExit, StartedSimDevice } from './lib/device/start';
export { DIP_SMOKER_F, sendDip } from './lib/device/dip';
export { assertChartShows, minuteStart, waitForFirstChartMinute } from './lib/device/chart-minute';
