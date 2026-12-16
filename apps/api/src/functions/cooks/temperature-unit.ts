import type { Device, DeviceConfiguration } from '@meatgeekv2/api-interfaces';

import { getDeviceOwnership, type DeviceOwnership } from '../../shared/cosmos/devices-repository';

/**
 * #705 — a Device's temperature unit and how a °F value is shown in it.
 * Readings, targets and every stored temperature are in °F; a Notification
 * and the Lock-screen Activity show them in the Device's unit.
 */

/** The unit a device shows temperatures in. Readings and targets are in °F. */
export type TemperatureUnit = DeviceConfiguration['temperatureUnit'];

/**
 * #828 — the one place the rule is written: a Cook's temperatures are shown
 * in its Device's unit, °F when that can't be found. Answers the owned
 * Device's `configuration.temperatureUnit`; answers `fahrenheit` when the
 * lookup throws, the Device is not the caller's, or no unit is set. Never
 * throws: on time in the wrong unit beats late.
 */
export async function deviceTemperatureUnit(
  userId: string,
  deviceId: string,
  lookup: (userId: string, deviceId: string) => Promise<DeviceOwnership> = getDeviceOwnership
): Promise<TemperatureUnit> {
  try {
    const ownership = await lookup(userId, deviceId);
    if (ownership.status === 'owned') {
      return unitOfDevice(ownership.device);
    }
  } catch {
    // Shown in °F.
  }
  return 'fahrenheit';
}

/**
 * The unit a stored Device names, `fahrenheit` when it names none. #1009: the
 * same answer is copied into the Device's twin (devices/device-unit-step.ts).
 */
export function unitOfDevice(device: Pick<Device, 'configuration'>): TemperatureUnit {
  return device.configuration?.temperatureUnit ?? 'fahrenheit';
}

/**
 * A °F value in the device's unit, as the live panel shows it
 * (apps/web/src/live/format.ts `toDisplayUnit`, and the iOS `LiveText`):
 * converted, rounded half up to one decimal. A -0 (from -0.04 °C) is shown
 * as "0": its only callers put it in a string, and `${-0}` is "0".
 */
export function toDisplayUnit(fahrenheit: number, unit: TemperatureUnit): number {
  const value = unit === 'celsius' ? ((fahrenheit - 32) * 5) / 9 : fahrenheit;
  return Math.round(value * 10) / 10;
}

export function unitSymbol(unit: TemperatureUnit): string {
  return unit === 'celsius' ? '°C' : '°F';
}
