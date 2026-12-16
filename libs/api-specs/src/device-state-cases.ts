// #967: the shared table of Device state cases, for tests. The table is
// ../device-state/cases.json; ../device-state/README.md says what each column
// means and how the API, the web and iOS load it. Import this module as
// `@meatgeekv2/api-specs/device-state-cases`, never from the package's entry
// point: it reads the file from the repository, so it is no use in a build.
import * as fs from 'fs';
import * as path from 'path';

import type { components } from './generated/types';
import { LIVE_WINDOW_INTERVALS } from './index';

type DeviceState = components['schemas']['DeviceState'];

/** One row of the table, with its Reading's age worked out in seconds. */
export interface DeviceStateCase {
  readonly name: string;
  /** What IoT Hub says: connected or not. */
  readonly connected: boolean;
  /** The Device's reading interval, in seconds. */
  readonly readingIntervalS: number;
  /**
   * The latest Reading's age at the moment of judging, in seconds; `null`
   * when the Device has no Reading at all. A row writes an age near the Live
   * window's edge as whole windows plus seconds; this is that, worked out with
   * the contract's `LIVE_WINDOW_INTERVALS`.
   */
  readonly readingAgeS: number | null;
  /** The Device state the row expects. */
  readonly state: DeviceState;
  /** The badge text a client's live panel and device row show for the row. */
  readonly badge: string;
}

const DEVICE_STATE_CASES_FILE = path.resolve(__dirname, '../device-state/cases.json');

const STATES: readonly DeviceState[] = ['live', 'online', 'offline'];

function fail(message: string): never {
  throw new Error(`${DEVICE_STATE_CASES_FILE}: ${message}`);
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

function wholeNumber(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    fail(`${what} is not a whole number of seconds or windows`);
  }
  return value;
}

function readingAgeS(age: unknown, readingIntervalS: number, row: string): number | null {
  if (age === null) return null;
  if (typeof age !== 'object') fail(`${row}: readingAge is neither null nor an object`);
  const unknownKeys = Object.keys(age).filter(key => key !== 'liveWindows' && key !== 'seconds');
  if (unknownKeys.length > 0) fail(`${row}: readingAge has ${unknownKeys.join(', ')}`);
  const windows = wholeNumber(field(age, 'liveWindows') ?? 0, `${row}: readingAge.liveWindows`);
  const seconds = wholeNumber(field(age, 'seconds') ?? 0, `${row}: readingAge.seconds`);
  return windows * LIVE_WINDOW_INTERVALS * readingIntervalS + seconds;
}

function parseCase(row: unknown, index: number): DeviceStateCase {
  const name = field(row, 'name');
  if (typeof name !== 'string' || name === '') fail(`case ${index} has no name`);
  const connected = field(row, 'connected');
  if (typeof connected !== 'boolean') fail(`${name}: connected is not true or false`);
  const readingIntervalS = wholeNumber(field(row, 'readingIntervalS'), `${name}: readingIntervalS`);
  if (readingIntervalS === 0) fail(`${name}: readingIntervalS is 0`);
  const state = STATES.find(known => known === field(row, 'state'));
  if (state === undefined) fail(`${name}: state is not one of ${STATES.join(', ')}`);
  const badge = field(row, 'badge');
  if (typeof badge !== 'string' || badge === '') fail(`${name}: badge is empty`);
  return {
    name,
    connected,
    readingIntervalS,
    readingAgeS: readingAgeS(field(row, 'readingAge'), readingIntervalS, name),
    state,
    badge,
  };
}

/** The table's own `liveWindowIntervals`: the window its badge texts were written for. */
export function deviceStateCasesWindow(): unknown {
  return field(readTable(), 'liveWindowIntervals');
}

function readTable(): unknown {
  return JSON.parse(fs.readFileSync(DEVICE_STATE_CASES_FILE, 'utf8'));
}

/** Every row of the table, in order. Throws when a row is malformed. */
export function deviceStateCases(): DeviceStateCase[] {
  const cases = field(readTable(), 'cases');
  if (!Array.isArray(cases) || cases.length === 0) fail('has no cases');
  return cases.map(parseCase);
}
