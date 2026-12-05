import type { DeviceConfiguration } from '@meatgeekv2/api-interfaces';

/**
 * #705 — a Device's temperature unit and how a °F value is shown in it.
 * Readings, targets and every stored temperature are in °F; a Notification
 * and the Lock-screen Activity show them in the Device's unit.
 */

/** The unit a device shows temperatures in. Readings and targets are in °F. */
export type TemperatureUnit = DeviceConfiguration['temperatureUnit'];

/**
 * A °F value in the device's unit, as the live panel shows it
 * (apps/web/src/live/format.ts `toDisplayUnit`, and the iOS `LiveText`):
 * converted, rounded half up to one decimal, never -0.
 */
export function toDisplayUnit(fahrenheit: number, unit: TemperatureUnit): number {
  const value = unit === 'celsius' ? ((fahrenheit - 32) * 5) / 9 : fahrenheit;
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function unitSymbol(unit: TemperatureUnit): string {
  return unit === 'celsius' ? '°C' : '°F';
}
