import type { InvocationContext } from '@azure/functions';
import type { Device } from '@meatgeekv2/api-interfaces';

import type { DeviceTwinPort } from '../../shared/iothub/device-twin';
import { writeTemperatureUnit } from '../../shared/iothub/device-unit-twin';
import { deviceTwinFailureReason } from '../cooks/device-twin-step';
import { unitOfDevice } from '../cooks/temperature-unit';

/**
 * #1009 — after PATCH /devices/{id} or a claim has stored the Device, copy its
 * temperature unit ({@link unitOfDevice}: `configuration.temperatureUnit`,
 * else `fahrenheit`) into the twin's desired properties.
 *
 * Cosmos is the truth and the request already succeeded there, so a twin
 * failure never changes the answer: it is logged as a warning with its fixed
 * code (`deviceUnitTwin failed: iothub_get_twin_status_503`), and the next
 * PATCH of the Device, or its next claim, writes the unit again.
 */
export async function copyUnitToTwin(
  getDeviceTwin: () => DeviceTwinPort,
  device: Device,
  context: InvocationContext
): Promise<void> {
  const unit = unitOfDevice(device);
  try {
    const outcome = await writeTemperatureUnit(getDeviceTwin(), device.id, unit);
    context.log(`deviceUnitTwin ${outcome} (${unit})`);
  } catch (error) {
    // getDeviceTwin throws DeviceTwinError('configuration') when the hub
    // hostname setting is missing; that, too, is only a fixed code.
    context.warn(`deviceUnitTwin failed: ${deviceTwinFailureReason(error)}`);
  }
}
