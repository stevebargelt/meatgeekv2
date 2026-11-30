import type { TemperatureReading } from '@meatgeekv2/api-interfaces';

import {
  DEFAULT_SMOKER_RANGE,
  applySmokerReadings,
  changeSmokerRange,
  changeSmokerTarget,
  currentSmokerTarget,
  invalidSmokerRange,
  invalidSmokerTarget,
  smokerReadyText,
  startSmoker,
  type SmokerRuleState,
} from './smoker-rule';

const T0 = Date.parse('2026-11-27T12:00:00.000Z');
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();

function reading(seconds: number, smokerTemp?: number): TemperatureReading {
  return {
    deviceId: 'dev-1',
    cookId: 'cook-1',
    timestamp: at(seconds),
    ...(smokerTemp !== undefined ? { smokerTemp } : {}),
  };
}

function started(smokerTarget: number | null = 225, range?: number): SmokerRuleState {
  return startSmoker({
    smokerTarget: smokerTarget ?? undefined,
    ownerDefaultRange: range,
    at: at(0),
  });
}

describe('smoker rule (#295)', () => {
  describe('start', () => {
    it('applies the Owner’s default Smoker Range', () => {
      expect(started(225, 15).smokerRange).toBe(15);
    });

    it('falls back to the default default, ±25 °F', () => {
      expect(DEFAULT_SMOKER_RANGE).toBe(25);
      expect(started(225).smokerRange).toBe(25);
    });

    it('takes a Smoker Range given for the Cook over the Owner’s default', () => {
      const state = startSmoker({
        smokerTarget: 225,
        smokerRange: 10,
        ownerDefaultRange: 15,
        at: at(0),
      });
      expect(state.smokerRange).toBe(10);
    });

    it('starts the history with the first Smoker Target and Smoker Ready pending', () => {
      const state = started(225);
      expect(state.smokerTargets).toEqual([{ temperature: 225, setAt: at(0) }]);
      expect(currentSmokerTarget(state)).toBe(225);
      expect(state.smokerReady).toEqual({ state: 'pending' });
    });

    it('starts with no history when the Cook has no Smoker Target', () => {
      const state = started(null);
      expect(state.smokerTargets).toEqual([]);
      expect(currentSmokerTarget(state)).toBeUndefined();
    });
  });

  describe('Smoker Ready', () => {
    it('is ready on the second Reading in a row inside the Smoker Range', () => {
      const state = applySmokerReadings(started(225), [reading(5, 200), reading(10, 205)]);
      expect(state.smokerReady).toEqual({ state: 'ready', readyAt: at(10), temperature: 205 });
    });

    it('counts both edges of the Smoker Range as inside', () => {
      const edges = applySmokerReadings(started(225), [reading(5, 200), reading(10, 250)]);
      expect(edges.smokerReady.state).toBe('ready');
    });

    it('is not ready on one Reading inside the Smoker Range', () => {
      const state = applySmokerReadings(started(225), [reading(5, 210)]);
      expect(state.smokerReady.state).toBe('pending');
      const next = applySmokerReadings(state, [reading(10, 211)]);
      expect(next.smokerReady).toEqual({ state: 'ready', readyAt: at(10), temperature: 211 });
    });

    it('needs the two Readings in a row: one outside in between starts over', () => {
      const state = applySmokerReadings(started(225), [
        reading(5, 210),
        reading(10, 150),
        reading(15, 212),
      ]);
      expect(state.smokerReady.state).toBe('pending');
      expect(applySmokerReadings(state, [reading(20, 214)]).smokerReady.readyAt).toBe(at(20));
    });

    it('does not count a Reading above the Smoker Range', () => {
      const state = applySmokerReadings(started(225), [reading(5, 251), reading(10, 260)]);
      expect(state.smokerReady.state).toBe('pending');
    });

    it('skips a Reading with no Smoker Probe temperature without breaking the run', () => {
      const state = applySmokerReadings(started(225), [
        reading(5, 210),
        reading(10),
        reading(15, 212),
      ]);
      expect(state.smokerReady).toEqual({ state: 'ready', readyAt: at(15), temperature: 212 });
    });

    it('orders Readings oldest first', () => {
      const state = applySmokerReadings(started(225), [reading(10, 212), reading(5, 210)]);
      expect(state.smokerReady.readyAt).toBe(at(10));
    });

    it('fires once per Smoker Target: leaving and re-entering the range keeps it ready', () => {
      const ready = applySmokerReadings(started(225), [reading(5, 210), reading(10, 212)]);
      const after = applySmokerReadings(ready, [
        reading(15, 150),
        reading(20, 220),
        reading(25, 221),
      ]);
      expect(after.smokerReady).toBe(ready.smokerReady);
    });

    it('never fires for a Cook with no Smoker Target', () => {
      const state = applySmokerReadings(started(null), [reading(5, 225), reading(10, 225)]);
      expect(state.smokerReady).toEqual({ state: 'pending' });
    });

    it('returns the same state when nothing changed', () => {
      const state = applySmokerReadings(started(225), [reading(5, 100)]);
      expect(applySmokerReadings(state, [reading(5, 100), reading(3)])).toBe(state);
    });

    it('does not let a late or redelivered Reading bridge over one outside the range', () => {
      const broken = applySmokerReadings(started(225), [reading(5, 210), reading(10, 150)]);
      const state = applySmokerReadings(broken, [
        reading(5, 210),
        reading(7, 211),
        reading(15, 212),
      ]);
      expect(state.smokerReady.state).toBe('pending');
      expect(applySmokerReadings(state, [reading(20, 213)]).smokerReady.readyAt).toBe(at(20));
    });
  });

  describe('a Smoker Target change', () => {
    const ready = (): SmokerRuleState =>
      applySmokerReadings(started(225), [reading(5, 210), reading(10, 212)]);

    it('keeps the history and makes the new value current', () => {
      const state = changeSmokerTarget(ready(), 275, at(100));
      expect(state.smokerTargets).toEqual([
        { temperature: 225, setAt: at(0) },
        { temperature: 275, setAt: at(100) },
      ]);
      expect(currentSmokerTarget(state)).toBe(275);
    });

    it('makes Smoker Ready pending again', () => {
      expect(changeSmokerTarget(ready(), 275, at(100)).smokerReady).toEqual({ state: 'pending' });
    });

    it('fires Smoker Ready again for the new Smoker Target', () => {
      const changed = changeSmokerTarget(ready(), 275, at(100));
      const warming = applySmokerReadings(changed, [reading(105, 230), reading(110, 240)]);
      expect(warming.smokerReady.state).toBe('pending');
      const state = applySmokerReadings(warming, [reading(115, 252), reading(120, 260)]);
      expect(state.smokerReady).toEqual({ state: 'ready', readyAt: at(120), temperature: 260 });
    });

    it('does not count a Reading already seen before the change', () => {
      const changed = changeSmokerTarget(ready(), 230, at(100));
      const redelivered = applySmokerReadings(changed, [reading(5, 210), reading(10, 212)]);
      expect(redelivered.smokerReady.state).toBe('pending');
      const state = applySmokerReadings(redelivered, [reading(15, 229), reading(20, 231)]);
      expect(state.smokerReady.readyAt).toBe(at(20));
    });

    it('does not count a Reading seen outside the old range before the change', () => {
      const cold = applySmokerReadings(started(225), [reading(5, 199), reading(10, 198)]);
      const changed = changeSmokerTarget(cold, 200, at(100));
      const redelivered = applySmokerReadings(changed, [reading(5, 199), reading(10, 198)]);
      expect(redelivered.smokerReady.state).toBe('pending');
    });

    it('does not count a Reading seen after Smoker Ready, before the change', () => {
      const ready = applySmokerReadings(started(225), [
        reading(5, 210),
        reading(10, 212),
        reading(15, 274),
        reading(20, 276),
      ]);
      const changed = changeSmokerTarget(ready, 275, at(100));
      const redelivered = applySmokerReadings(changed, [reading(15, 274), reading(20, 276)]);
      expect(redelivered.smokerReady.state).toBe('pending');
    });

    it('drops a half-counted Reading from before the change', () => {
      const half = applySmokerReadings(started(225), [reading(5, 210)]);
      const changed = changeSmokerTarget(half, 215, at(100));
      expect(applySmokerReadings(changed, [reading(10, 212)]).smokerReady.state).toBe('pending');
    });

    it('sets a first Smoker Target on a Cook that had none', () => {
      const state = changeSmokerTarget(started(null), 250, at(50));
      expect(state.smokerTargets).toEqual([{ temperature: 250, setAt: at(50) }]);
      expect(state.smokerReady).toEqual({ state: 'pending' });
    });

    it('returns the same state for the value already current', () => {
      const state = ready();
      expect(changeSmokerTarget(state, 225, at(100))).toBe(state);
    });

    it('applies the Smoker Target an acknowledged Milestone carries', () => {
      // acknowledgeMilestone (./milestone-rule.ts) hands back the Smoker Target; the caller applies it here.
      const state = changeSmokerTarget(ready(), 275, at(200));
      expect(state.smokerTargets[state.smokerTargets.length - 1]).toEqual({
        temperature: 275,
        setAt: at(200),
      });
    });
  });

  describe('a Smoker Range change', () => {
    it('changes the range and keeps Smoker Ready', () => {
      const ready = applySmokerReadings(started(225), [reading(5, 210), reading(10, 212)]);
      const state = changeSmokerRange(ready, 10);
      expect(state.smokerRange).toBe(10);
      expect(state.smokerReady).toEqual(ready.smokerReady);
    });

    it('moves the range a pending Smoker Ready checks against', () => {
      const state = changeSmokerRange(started(225), 5);
      expect(
        applySmokerReadings(state, [reading(5, 210), reading(10, 212)]).smokerReady.state
      ).toBe('pending');
    });

    it('returns the same state for the range already set', () => {
      const state = started(225);
      expect(changeSmokerRange(state, 25)).toBe(state);
    });
  });

  describe('validation', () => {
    it('accepts a finite Smoker Target above 0 and up to 1000 °F', () => {
      expect(invalidSmokerTarget(225)).toBeUndefined();
      expect(invalidSmokerTarget(Number.NaN)).toBeDefined();
      expect(invalidSmokerTarget('225')).toBeDefined();
      expect(invalidSmokerTarget(0)).toBeDefined();
      expect(invalidSmokerTarget(1001)).toBeDefined();
    });

    it('accepts a Smoker Range above 0 and up to 200 °F', () => {
      expect(invalidSmokerRange(25)).toBeUndefined();
      expect(invalidSmokerRange(0)).toBeDefined();
      expect(invalidSmokerRange(-5)).toBeDefined();
      expect(invalidSmokerRange(201)).toBeDefined();
      expect(invalidSmokerRange(Number.POSITIVE_INFINITY)).toBeDefined();
    });
  });

  describe('the Notification text', () => {
    it('reads "<Cook>: Smoker ready at <temp>" in the device’s unit', () => {
      expect(smokerReadyText({ cookName: 'Brisket', temperature: 226, unit: 'fahrenheit' })).toBe(
        'Brisket: Smoker ready at 226 °F'
      );
      expect(smokerReadyText({ cookName: 'Brisket', temperature: 226, unit: 'celsius' })).toBe(
        'Brisket: Smoker ready at 107.8 °C'
      );
    });
  });
});
