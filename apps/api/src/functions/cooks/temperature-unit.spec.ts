import * as fs from 'fs';
import * as path from 'path';

import type { DeviceOwnership } from '../../shared/cosmos/devices-repository';
import { deviceTemperatureUnit } from './temperature-unit';

/**
 * #828 — the rule "a Cook's temperatures are shown in its Device's unit, °F
 * when that can't be found" is written once, in deviceTemperatureUnit.
 */

const owned = (temperatureUnit?: 'celsius' | 'fahrenheit'): DeviceOwnership => ({
  status: 'owned',
  device: {
    id: 'meatgeek3',
    userId: 'user-1',
    name: 'meatgeek3',
    model: 'MeatGeek',
    isActive: true,
    configuration:
      temperatureUnit === undefined ? undefined : { temperatureUnit, pollingInterval: 5 },
  },
  requestCharge: 1,
});

describe('deviceTemperatureUnit', () => {
  it('answers celsius for an owned Device set to Celsius, read for that user and Device', async () => {
    const calls: [string, string][] = [];
    const unit = await deviceTemperatureUnit('user-1', 'meatgeek3', async (userId, deviceId) => {
      calls.push([userId, deviceId]);
      return owned('celsius');
    });

    expect(unit).toBe('celsius');
    expect(calls).toEqual([['user-1', 'meatgeek3']]);
  });

  it('answers fahrenheit for an owned Device set to Fahrenheit', async () => {
    await expect(
      deviceTemperatureUnit('user-1', 'meatgeek3', async () => owned('fahrenheit'))
    ).resolves.toBe('fahrenheit');
  });

  it('answers fahrenheit when the owned Device has no unit set', async () => {
    await expect(
      deviceTemperatureUnit('user-1', 'meatgeek3', async () => owned(undefined))
    ).resolves.toBe('fahrenheit');
  });

  it('answers fahrenheit, and throws nothing, when the lookup rejects', async () => {
    await expect(
      deviceTemperatureUnit('user-1', 'meatgeek3', () => Promise.reject(new Error('cosmos down')))
    ).resolves.toBe('fahrenheit');
  });

  it('answers fahrenheit, and throws nothing, when the lookup throws before it returns a promise', async () => {
    await expect(
      deviceTemperatureUnit('user-1', 'meatgeek3', () => {
        throw new Error('COSMOS_ENDPOINT is not set');
      })
    ).resolves.toBe('fahrenheit');
  });

  it.each(['foreign', 'unknown'] as const)(
    'answers fahrenheit when the Device is %s to the caller',
    async status => {
      await expect(
        deviceTemperatureUnit('user-1', 'meatgeek3', async () => ({ status, requestCharge: 1 }))
      ).resolves.toBe('fahrenheit');
    }
  );
});

// Stryker instruments source files in its sandbox, so the source-text tests
// below would fail for reasons unrelated to a mutant (see #416).
const itOnSourceText = process.env['STRYKER_MUTATOR_WORKER'] ? it.skip : it;

const API_SRC = path.resolve(__dirname, '../..');
const COOKS = __dirname;

function productionSources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return productionSources(full);
    return /\.ts$/.test(entry.name) && !/\.(spec|testing)\.ts$/.test(entry.name) ? [full] : [];
  });
}

describe('the temperature unit rule', () => {
  itOnSourceText('is written only in temperature-unit.ts', () => {
    const writers = productionSources(API_SRC)
      .filter(file => fs.readFileSync(file, 'utf8').includes("temperatureUnit ?? 'fahrenheit'"))
      .map(file => path.relative(API_SRC, file));

    expect(writers).toEqual([path.join('functions', 'cooks', 'temperature-unit.ts')]);
  });

  // The wiring a unit test cannot see: each production default of
  // temperatureUnitOf is deviceTemperatureUnit itself.
  itOnSourceText.each([
    'notifications/notifications.ts',
    'record-targets-reached.ts',
    'restart-cook-activities.ts',
    // #829: Start's and Stop's Activity unit comes through the module.
    'lock-screen/default-lock-screen-activity.ts',
  ])('is the default temperatureUnitOf of %s', file => {
    const source = fs.readFileSync(path.join(COOKS, file), 'utf8');

    expect(source).toMatch(/^\s*temperatureUnitOf: deviceTemperatureUnit,$/m);
    expect(source.match(/^\s*temperatureUnitOf:/gm)).toHaveLength(1);
  });

  itOnSourceText("reuses the start's own ownership read for the Activity unit", () => {
    expect(fs.readFileSync(path.join(COOKS, 'start-cook.ts'), 'utf8')).toMatch(
      /settleStart\(storedCook, result\.outcome, \{\s*pushTokenId,\s*ownership,\s*\}\)/
    );
  });
});
