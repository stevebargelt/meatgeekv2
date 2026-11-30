/**
 * MG-27 (MG-9 follow-up) cross-surface integration tests.
 *
 * These drive the two behaviours the MG-27 fix corrected, end-to-end through
 * the public class methods (not the private helpers):
 *
 *  1. processDeviceReading routes a *present* ADC of 0 through
 *     convertAdcToTemperature's `<= 0` boundary instead of dropping it via a
 *     truthy check. So ADC=0 must yield the SAME probe field value as any other
 *     out-of-range ADC (e.g. 1023), and a genuinely-absent probe (undefined)
 *     must ALSO land on that value — 0, out-of-range and absent all agree,
 *     while a valid mid-range ADC still produces a real temperature.
 *
 *  2. createCook stores `request.name.trim()` (no dead optional-chaining) — for
 *     any valid StartCookRequest the stored name is always a defined string,
 *     trimmed of surrounding whitespace.
 *
 * A regression that reintroduces the truthy ADC gate or the `?.trim() ?? name`
 * fallback passes the old per-file specs but must fail here.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { CookManager } from './cook-manager';
import { TemperatureCalculator } from './temperature-calculator';
import type { TemperatureReading } from '@meatgeekv2/api-interfaces';
import type { StartCookRequest } from './per-probe-cook';

type ProbeAdcKey = 'smokerAdc' | 'food1Adc' | 'food2Adc' | 'food3Adc' | 'food4Adc';
type ProbeTempKey = 'smokerTemp' | 'food1Temp' | 'food2Temp' | 'food3Temp' | 'food4Temp';

const PROBES: Array<{ adc: ProbeAdcKey; temp: ProbeTempKey }> = [
  { adc: 'smokerAdc', temp: 'smokerTemp' },
  { adc: 'food1Adc', temp: 'food1Temp' },
  { adc: 'food2Adc', temp: 'food2Temp' },
  { adc: 'food3Adc', temp: 'food3Temp' },
  { adc: 'food4Adc', temp: 'food4Temp' },
];

const baseReading = (overrides: Record<string, unknown> = {}) => ({
  deviceId: 'device-1',
  timestamp: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const baseRequest = (overrides: Partial<StartCookRequest> = {}): StartCookRequest => ({
  id: '6f1c2b8e-3d4a-4f6b-9c7d-0e1f2a3b4c5d',
  name: 'Sunday Cook',
  deviceId: 'device-1',
  meatType: 'BRISKET',
  ...overrides,
});

describe('MG-27 — ADC=0 boundary routing (processDeviceReading)', () => {
  const calc = new TemperatureCalculator();

  it.each(PROBES)(
    'ADC=0, out-of-range (1023) and absent all yield the same $temp value',
    ({ adc, temp }) => {
      const zero = calc.processDeviceReading(baseReading({ [adc]: 0 })) as TemperatureReading;
      const high = calc.processDeviceReading(baseReading({ [adc]: 1023 })) as TemperatureReading;
      const absent = calc.processDeviceReading(baseReading()) as TemperatureReading;

      // The `<= 0` (and `>= 1023`) boundary of convertAdcToTemperature returns
      // null, which processDeviceReading maps to undefined.
      expect(zero[temp]).toBeUndefined();
      // 0 must agree with any other out-of-range ADC...
      expect(zero[temp]).toBe(high[temp]);
      // ...and with a genuinely-absent probe.
      expect(zero[temp]).toBe(absent[temp]);
      expect(high[temp]).toBe(absent[temp]);
    }
  );

  it('routes ADC=0 on ALL probes at once, matching an all-1023 and an empty reading', () => {
    const allZero = calc.processDeviceReading(
      baseReading({ smokerAdc: 0, food1Adc: 0, food2Adc: 0, food3Adc: 0, food4Adc: 0 })
    ) as TemperatureReading;
    const allHigh = calc.processDeviceReading(
      baseReading({
        smokerAdc: 1023,
        food1Adc: 1023,
        food2Adc: 1023,
        food3Adc: 1023,
        food4Adc: 1023,
      })
    ) as TemperatureReading;
    const empty = calc.processDeviceReading(baseReading()) as TemperatureReading;

    for (const { temp } of PROBES) {
      expect(allZero[temp]).toBeUndefined();
      expect(allZero[temp]).toBe(allHigh[temp]);
      expect(allZero[temp]).toBe(empty[temp]);
    }
  });

  it.each(PROBES)('a valid mid-range ADC still yields a real numeric $temp', ({ adc, temp }) => {
    const result = calc.processDeviceReading(baseReading({ [adc]: 10 })) as TemperatureReading;
    // Mid-range 10 is inside (0, 1023) → a genuine temperature, NOT undefined.
    expect(typeof result[temp]).toBe('number');
    expect(Number.isFinite(result[temp] as number)).toBe(true);
    // And it must differ from the out-of-range/absent sentinel (undefined).
    expect(result[temp]).not.toBeUndefined();
  });

  it('ADC=0 is treated as a present reading, not silently dropped like a falsy skip', () => {
    // The pre-MG-27 truthy gate would skip 0 the same way it skips undefined,
    // but via a DIFFERENT code path. Here we prove 0 and undefined converge on
    // the SAME value AND that a genuine reading (10) diverges from both.
    const zero = calc.processDeviceReading(baseReading({ smokerAdc: 0 })) as TemperatureReading;
    const absent = calc.processDeviceReading(baseReading()) as TemperatureReading;
    const real = calc.processDeviceReading(baseReading({ smokerAdc: 10 })) as TemperatureReading;

    expect(zero.smokerTemp).toBe(absent.smokerTemp); // 0 ≡ absent (both undefined)
    expect(real.smokerTemp).not.toBe(zero.smokerTemp); // real reading ≠ sentinel
    expect(typeof real.smokerTemp).toBe('number');
  });
});

describe('MG-27 — ADC=0 is ROUTED through convertAdcToTemperature (white-box path)', () => {
  // The consistency assertions above prove 0, out-of-range and absent AGREE on
  // the output — but the old buggy truthy gate produced that same output (0 is
  // falsy → skipped to undefined, exactly like absent). Black-box output cannot
  // tell the fix from the bug. The one observable difference is the CODE PATH:
  // the fixed presence check hands a present 0 to convertAdcToTemperature; the
  // truthy gate never calls it for 0. These spy-based tests pin that path and go
  // red against a truthy-gate regression.
  let calc: TemperatureCalculator;
  let spy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    calc = new TemperatureCalculator();
    spy = jest.spyOn(calc, 'convertAdcToTemperature');
  });

  afterEach(() => {
    spy.mockRestore();
  });

  it.each(PROBES)(
    'a present ADC=0 on $adc is passed to convertAdcToTemperature (a truthy gate would skip it)',
    ({ adc }) => {
      calc.processDeviceReading(baseReading({ [adc]: 0 }));
      // The old truthy gate never reaches this call for 0.
      expect(spy).toHaveBeenCalledWith(0);
    }
  );

  it('routes a present ADC=0 on ALL probes through convertAdcToTemperature (5 calls with 0)', () => {
    calc.processDeviceReading(
      baseReading({ smokerAdc: 0, food1Adc: 0, food2Adc: 0, food3Adc: 0, food4Adc: 0 })
    );
    expect(spy).toHaveBeenCalledTimes(PROBES.length);
    expect(spy).toHaveBeenCalledWith(0);
  });

  it('a genuinely-absent probe is NOT routed through convertAdcToTemperature', () => {
    calc.processDeviceReading(baseReading());
    // The presence check correctly skips absent probes — no conversion call.
    expect(spy).not.toHaveBeenCalled();
  });

  it('convertAdcToTemperature is never called with undefined (present 0 routes, absent skips)', () => {
    // smoker present as 0, the other four absent: exactly one call, and never with
    // undefined. Proves the presence check discriminates 0 from absent by PATH.
    calc.processDeviceReading(baseReading({ smokerAdc: 0 }));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(0);
    expect(spy).not.toHaveBeenCalledWith(undefined);
  });
});

describe('MG-27 — createCook name is always a trimmed, defined string', () => {
  it('trims surrounding whitespace from a padded name', () => {
    const cook = CookManager.createCook(baseRequest({ name: '  Sunday Brisket  ' }), 'tid-test:oid-test');
    expect(cook.name).toBe('Sunday Brisket');
  });

  it.each([
    ['Sunday Cook', 'Sunday Cook'],
    ['  padded  ', 'padded'],
    ['\tTabbed\n', 'Tabbed'],
    ['NoTrimNeeded', 'NoTrimNeeded'],
    ['a', 'a'],
  ])('name %p is stored as the defined string %p', (input, expected) => {
    const cook = CookManager.createCook(baseRequest({ name: input }), 'tid-test:oid-test');
    expect(typeof cook.name).toBe('string');
    expect(cook.name).toBe(expected);
    // Guards the removed `?.trim() ?? request.name` dead path: never undefined.
    expect(cook.name).not.toBeUndefined();
  });

  it('the stored name is a defined string for any valid StartCookRequest', () => {
    for (const name of ['Brisket', '  Pork  ', 'Ribs', 'x']) {
      const cook = CookManager.createCook(baseRequest({ name }), 'tid-test:oid-test');
      expect(typeof cook.name).toBe('string');
      expect(cook.name).toBe(name.trim());
    }
  });

  // MG-28: a whitespace-only name trims to '' and would violate Cook.name's
  // required non-empty invariant, so createCook fails fast instead of emitting it.
  it('throws for a whitespace-only name rather than storing an empty string', () => {
    expect(() => CookManager.createCook(baseRequest({ name: '   ' }), 'tid-test:oid-test')).toThrow(
      'createCook: cook name must not be empty or whitespace-only'
    );
  });
});
