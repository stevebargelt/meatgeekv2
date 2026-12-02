import type { components } from '@meatgeekv2/api-specs/types';

export type TemperatureUnit = components['schemas']['TemperatureUnit'];

/**
 * A reading in the device's unit. Readings arrive in °F (the spec's
 * TemperatureReading), so a celsius device's are converted. Rounded to one
 * decimal; "—" when the device sent no value for the channel.
 */
export function formatTemperature(fahrenheit: number | undefined, unit: TemperatureUnit): string {
  if (fahrenheit === undefined) return '—';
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
 * Rounded to one decimal, as toDisplayUnit.
 */
export function formatTemperatureSpread(fahrenheit: number, unit: TemperatureUnit): string {
  const value = toOneDecimal(unit === 'celsius' ? (fahrenheit * 5) / 9 : fahrenheit);
  return `± ${value} ${unitSymbol(unit)}`;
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
