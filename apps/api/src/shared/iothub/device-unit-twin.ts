import type { DeviceConfiguration } from '@meatgeekv2/api-interfaces';

import { DeviceTwinError, type DeviceTwin, type DeviceTwinPort } from './device-twin';

/**
 * #1009 — the Device's temperature unit, written to its twin so the Device's
 * own displays can show it. The unit lives in Cosmos (`configuration
 * .temperatureUnit`); the twin carries a copy to the device, where the
 * data-pusher reads it and tells the controller (`set_temperature_unit`).
 *
 * TWIN CONTRACT
 *   desired.temperatureUnit  `fahrenheit` or `celsius` (the contract's
 *                            `temperatureUnit` values), or absent before the
 *                            API first writes it. Absent means "not told":
 *                            the controller keeps its last known unit, else °F.
 *
 * ONE ATTEMPT
 *   1. GET the twin and keep its etag.
 *   2. If desired.temperatureUnit already is the unit, stop (`unchanged`).
 *   3. Otherwise PATCH `{ temperatureUnit }` with If-Match on that etag.
 * A 412 starts a new attempt, up to {@link DEVICE_UNIT_TWIN_MAX_ATTEMPTS}. A
 * device with no twin (404 on either call) answers `noTwin`. Any other failure
 * throws its {@link DeviceTwinError}, whose `code` is safe to log.
 */

/** The desired property the device reads its unit from. */
export const TEMPERATURE_UNIT_DESIRED_KEY = 'temperatureUnit';

/** Attempts (each a twin read and at most one PATCH) per write. */
export const DEVICE_UNIT_TWIN_MAX_ATTEMPTS = 3;

type TemperatureUnit = DeviceConfiguration['temperatureUnit'];

type DeviceUnitTwinOutcome = 'patched' | 'unchanged' | 'noTwin';

export async function writeTemperatureUnit(
  twins: DeviceTwinPort,
  deviceId: string,
  unit: TemperatureUnit
): Promise<DeviceUnitTwinOutcome> {
  for (let attempt = 1; ; attempt++) {
    let twin: DeviceTwin;
    try {
      twin = await twins.getTwin(deviceId);
    } catch (error) {
      if (error instanceof DeviceTwinError && error.isNotFound) {
        return 'noTwin';
      }
      throw error;
    }
    if (twin.desired[TEMPERATURE_UNIT_DESIRED_KEY] === unit) {
      return 'unchanged';
    }
    try {
      await twins.patchDesired(deviceId, { [TEMPERATURE_UNIT_DESIRED_KEY]: unit }, twin.etag);
      return 'patched';
    } catch (error) {
      if (
        error instanceof DeviceTwinError &&
        error.isPreconditionFailed &&
        attempt < DEVICE_UNIT_TWIN_MAX_ATTEMPTS
      ) {
        continue;
      }
      if (error instanceof DeviceTwinError && error.isNotFound) {
        return 'noTwin';
      }
      throw error;
    }
  }
}
