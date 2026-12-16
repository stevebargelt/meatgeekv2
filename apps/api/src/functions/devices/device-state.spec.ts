import * as fs from 'fs';
import * as path from 'path';

import { deviceStateCases } from '@meatgeekv2/api-specs/device-state-cases';
import { load } from 'js-yaml';

import { DEFAULT_READING_INTERVAL_S, deviceState, liveWindowMs } from './device-state';
import { DEFAULT_DEVICE_CONFIGURATION } from '../../shared/cosmos/devices-repository';

/** #955: the Live window as the contract writes it, read from the spec's own file. */
function contractLiveWindowIntervals(): number {
  const file = path.resolve(
    __dirname,
    '../../../../../libs/api-specs/spec/components/schemas/device.yaml'
  );
  const schemas: unknown = load(fs.readFileSync(file, 'utf8'));
  const schema: unknown =
    typeof schemas === 'object' && schemas !== null
      ? Reflect.get(schemas, 'LiveWindowIntervals')
      : undefined;
  const values: unknown =
    typeof schema === 'object' && schema !== null ? Reflect.get(schema, 'enum') : undefined;
  const [value]: unknown[] = Array.isArray(values) ? values : [];
  if (typeof value !== 'number') {
    throw new Error(`${file} publishes no LiveWindowIntervals value`);
  }
  return value;
}

const T0 = Date.parse('2026-12-02T12:00:00.000Z');
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();
const clock = (seconds: number): Date => new Date(T0 + seconds * 1000);

describe('Device state Live / Online / Offline (#297)', () => {
  it("is Live within 3 reading intervals, 90 s at the API's default 30 s", () => {
    expect(DEFAULT_READING_INTERVAL_S).toBe(DEFAULT_DEVICE_CONFIGURATION.pollingInterval);
    expect(DEFAULT_READING_INTERVAL_S).toBe(30);
    expect(liveWindowMs()).toBe(90_000);
    expect(liveWindowMs(5)).toBe(15_000);
  });

  it("reads the Live window from the contract's LiveWindowIntervals (#955)", () => {
    const intervals = contractLiveWindowIntervals();
    expect(liveWindowMs(5)).toBe(intervals * 5_000);
    expect(liveWindowMs()).toBe(intervals * DEFAULT_READING_INTERVAL_S * 1000);
  });

  it('falls back to the default interval for one that is not a positive number', () => {
    expect(liveWindowMs(0)).toBe(90_000);
    expect(liveWindowMs(-5)).toBe(90_000);
    expect(liveWindowMs(Number.NaN)).toBe(90_000);
  });

  it.each(['connected', 'disconnected', 'unknown'] as const)(
    'is Live with a Reading 15 s old at a 5 s interval whatever IoT Hub says (%s)',
    connection => {
      expect(
        deviceState({ connection, latestReadingAt: at(0), readingIntervalS: 5, now: clock(15) })
      ).toBe('live');
    }
  );

  it('is no longer Live once the Reading is over 3 intervals old', () => {
    const input = { latestReadingAt: at(0), readingIntervalS: 5, now: new Date(T0 + 15_001) };
    expect(deviceState({ ...input, connection: 'connected' })).toBe('online');
    expect(deviceState({ ...input, connection: 'disconnected' })).toBe('offline');
  });

  it('uses the default interval when the Device has none', () => {
    const input = { connection: 'connected' as const, latestReadingAt: at(0) };
    expect(deviceState({ ...input, now: clock(90) })).toBe('live');
    expect(deviceState({ ...input, now: new Date(T0 + 90_001) })).toBe('online');
  });

  it("uses the Device's own reading interval", () => {
    const input = {
      connection: 'connected' as const,
      latestReadingAt: at(0),
      readingIntervalS: 60,
    };
    expect(deviceState({ ...input, now: clock(180) })).toBe('live');
    expect(deviceState({ ...input, now: clock(181) })).toBe('online');
  });

  it('is Online when connected with no Reading at all', () => {
    expect(
      deviceState({ connection: 'connected', latestReadingAt: undefined, now: clock(0) })
    ).toBe('online');
  });

  it('is Offline when not connected with no Reading at all', () => {
    expect(
      deviceState({ connection: 'disconnected', latestReadingAt: undefined, now: clock(0) })
    ).toBe('offline');
  });

  it('is unknown, not a Device state, when IoT Hub could not be asked and no Reading is recent', () => {
    expect(deviceState({ connection: 'unknown', latestReadingAt: at(0), now: clock(91) })).toBe(
      undefined
    );
    expect(
      deviceState({ connection: 'unknown', latestReadingAt: undefined, now: clock(0) })
    ).toBeUndefined();
  });

  it('counts a Reading stamped ahead of the server clock as fresh', () => {
    expect(
      deviceState({ connection: 'disconnected', latestReadingAt: at(600), now: clock(0) })
    ).toBe('live');
  });

  // #967: the shared table of Device state cases (libs/api-specs/device-state)
  // that the web and iOS test against too. The API judges the state only; the
  // badge text is the clients' concern.
  describe('over the shared table of Device state cases (#967)', () => {
    it.each(deviceStateCases().map(row => [row.name, row] as const))('%s', (_name, row) => {
      const now = clock(0);
      const latestReadingAt =
        row.readingAgeS === null ? undefined : new Date(T0 - row.readingAgeS * 1000).toISOString();
      expect(
        deviceState({
          connection: row.connected ? 'connected' : 'disconnected',
          latestReadingAt,
          readingIntervalS: row.readingIntervalS,
          now,
        })
      ).toBe(row.state);
    });
  });

  it('ignores a Reading time it cannot parse', () => {
    expect(
      deviceState({ connection: 'connected', latestReadingAt: 'not a time', now: clock(0) })
    ).toBe('online');
  });
});
