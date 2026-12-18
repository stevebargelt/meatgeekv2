import type { components } from '@meatgeekv2/api-specs/types';
import type { Device } from '../api/client';

export type TemperatureUnit = components['schemas']['TemperatureUnit'];

/**
 * The unit a Device's temperatures are shown in: its configured one, or the
 * API's DEFAULT_DEVICE_CONFIGURATION unit (fahrenheit) for a Device stored
 * without one. A caller that has not read the Device yet has no unit: it
 * passes `undefined`, never a guess (#649).
 */
export function deviceUnit(device: Device): TemperatureUnit {
  return device.configuration?.temperatureUnit ?? 'fahrenheit';
}

/**
 * A reading in the device's unit. Readings arrive in °F (the spec's
 * TemperatureReading), so a celsius device's are converted. Rounded to one
 * decimal; "—" when the device sent no value for the channel, or the unit is
 * not known yet.
 */
export function formatTemperature(
  fahrenheit: number | undefined,
  unit: TemperatureUnit | undefined
): string {
  if (fahrenheit === undefined || unit === undefined) return '—';
  return `${toDisplayUnit(fahrenheit, unit)} ${unitSymbol(unit)}`;
}

/** A °F value as a number in the device's unit, rounded to one decimal (formatTemperature's rule). */
export function toDisplayUnit(fahrenheit: number, unit: TemperatureUnit): number {
  return toOneDecimal(unit === 'celsius' ? ((fahrenheit - 32) * 5) / 9 : fahrenheit);
}

/**
 * A temperature typed in the device's unit, as °F for the API: a celsius
 * device's is converted and rounded to one decimal; a fahrenheit one is sent
 * as typed.
 */
export function toFahrenheit(value: number, unit: TemperatureUnit): number {
  return unit === 'celsius' ? toOneDecimal((value * 9) / 5 + 32) : value;
}

/**
 * A temperature difference in °F, such as the Smoker Range, as "± 25 °F" in
 * the device's unit: a celsius device's is scaled by 5/9, with no offset.
 * Rounded to one decimal, as toDisplayUnit; "—" when the unit is not known yet.
 */
export function formatTemperatureSpread(
  fahrenheit: number,
  unit: TemperatureUnit | undefined
): string {
  if (unit === undefined) return '—';
  return `± ${toDisplaySpread(fahrenheit, unit)} ${unitSymbol(unit)}`;
}

/** A temperature difference in °F as a number in the device's unit: scaled by 5/9 for celsius, one decimal. */
export function toDisplaySpread(fahrenheit: number, unit: TemperatureUnit): number {
  return toOneDecimal(unit === 'celsius' ? (fahrenheit * 5) / 9 : fahrenheit);
}

/**
 * A temperature difference typed in the device's unit, as °F for the API: a
 * celsius device's is scaled by 9/5 and rounded to one decimal; a fahrenheit
 * one is sent as typed.
 */
export function spreadToFahrenheit(value: number, unit: TemperatureUnit): number {
  return unit === 'celsius' ? toOneDecimal((value * 9) / 5) : value;
}

/** Rounded to one decimal, never -0. */
function toOneDecimal(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function unitSymbol(unit: TemperatureUnit): string {
  return unit === 'celsius' ? '°C' : '°F';
}

/** A duration as "12 s", "1 min 40 s" or "2 h 5 min". Negative counts as zero. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes} min ${total % 60} s`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
