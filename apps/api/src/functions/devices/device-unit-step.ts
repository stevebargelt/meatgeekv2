import type { InvocationContext } from '@azure/functions';
import type { Device } from '@meatgeekv2/api-interfaces';

import type { DeviceOwnership } from '../../shared/cosmos/devices-repository';
import type { DeviceTwinPort } from '../../shared/iothub/device-twin';
import { writeTemperatureUnit } from '../../shared/iothub/device-unit-twin';
import { deviceTwinFailureReason } from '../cooks/device-twin-step';
import { unitOfDevice } from '../cooks/temperature-unit';

/**
 * Rounds of "write the unit, read the stored Device back" before a copy that
 * keeps losing to newer changes of the Device gives up.
 */
export const DEVICE_UNIT_COPY_MAX_ROUNDS = 3;

/**
 * #1009 — after PATCH /devices/{id} or a claim has stored the Device, copy its
 * temperature unit ({@link unitOfDevice}: `configuration.temperatureUnit`,
 * else `fahrenheit`) into the twin's desired properties.
 *
 * ORDER
 *   1. Write the stored Device's unit to the twin (device-unit-twin.ts).
 *   2. Read the Device back from Cosmos (one point read). Two PATCHes of the
 *      same Device can store in one order and reach the twin in the other;
 *      when the stored unit is no longer the one just written, write the
 *      stored one, up to {@link DEVICE_UNIT_COPY_MAX_ROUNDS} rounds. A Device
 *      that is gone or no longer the caller's stops the copy (its next claim
 *      writes its unit). A Device with no twin skips the read.
 *
 * Cosmos is the truth and the request already succeeded there, so a twin
 * failure never changes the answer: it is logged as a warning with its fixed
 * code (`deviceUnitTwin failed: iothub_get_twin_status_503`,
 * `cosmos_device_read_failed`, `device_unit_twin_contended`), and the next
 * PATCH of the Device, or its next claim, writes the unit again. The read-back's
 * request charge is not in the response's.
 */
export async function copyUnitToTwin(
  getDeviceTwin: () => DeviceTwinPort,
  readStoredDevice: () => Promise<DeviceOwnership>,
  device: Device,
  context: InvocationContext
): Promise<void> {
  let unit = unitOfDevice(device);
  try {
    // getDeviceTwin throws DeviceTwinError('configuration') when the hub
    // hostname setting is missing; that, too, is only a fixed code.
    const twins = getDeviceTwin();
    for (let round = 1; ; round++) {
      const outcome = await writeTemperatureUnit(twins, device.id, unit);
      context.log(`deviceUnitTwin ${outcome} (${unit})`);
      if (outcome === 'noTwin') {
        return;
      }
      let stored: DeviceOwnership;
      try {
        stored = await readStoredDevice();
      } catch {
        // A Cosmos error's text can name the account; only a fixed code leaves.
        context.warn('deviceUnitTwin failed: cosmos_device_read_failed');
        return;
      }
      if (stored.status !== 'owned' || unitOfDevice(stored.device) === unit) {
        return;
      }
      if (round === DEVICE_UNIT_COPY_MAX_ROUNDS) {
        context.warn('deviceUnitTwin failed: device_unit_twin_contended');
        return;
      }
      unit = unitOfDevice(stored.device);
    }
  } catch (error) {
    context.warn(`deviceUnitTwin failed: ${deviceTwinFailureReason(error)}`);
  }
}
