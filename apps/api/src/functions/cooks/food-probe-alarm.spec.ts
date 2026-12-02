import type { FoodPort, TemperatureReading } from '@meatgeekv2/api-interfaces';

import {
  FOOD_PROBE_LOST_MS,
  acknowledgeAlarm,
  applyFoodProbeAlarmReadings,
  applySmokerAlarmReadings,
  clearAlarmsOnSmokerTargetChange,
  clearAlarmsOnStop,
  dueAlarmNotifications,
  foodProbeLostText,
  noAlarms,
  openAlarm,
  type AlarmRuleState,
  type FoodPortCut,
} from './alarm-rule';

const T0 = Date.parse('2026-12-01T12:00:00.000Z');
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();
const clock = (seconds: number): Date => new Date(T0 + seconds * 1000);

/** A Reading at `seconds` with these Food Port temperatures; a Port not given has none. */
function reading(
  seconds: number,
  food: Partial<Record<FoodPort, number>>,
  smokerTemp?: number
): TemperatureReading {
  return {
    deviceId: 'dev-1',
    cookId: 'cook-1',
    timestamp: at(seconds),
    ...(smokerTemp !== undefined ? { smokerTemp } : {}),
    ...(food[1] !== undefined ? { food1Temp: food[1] } : {}),
    ...(food[2] !== undefined ? { food2Temp: food[2] } : {}),
    ...(food[3] !== undefined ? { food3Temp: food[3] } : {}),
    ...(food[4] !== undefined ? { food4Temp: food[4] } : {}),
  };
}

/** Brisket on Food Port 1, Pork butt on Food Port 2; Ports 3 and 4 have no Cut. */
const CUTS: readonly FoodPortCut[] = [
  { id: 'cut-brisket', foodPort: 1 },
  { id: 'cut-butt', foodPort: 2 },
];

/** Food Port 2 drops out at 0 s; Port 1 keeps reading. Readings every 5 s from `from` to `to`. */
function port2Lost(from: number, to: number): TemperatureReading[] {
  const out: TemperatureReading[] = [];
  for (let s = from; s <= to; s += 5) out.push(reading(s, { 1: 150 }));
  return out;
}

/** Food Port 2 lost from 0 s to 30 s: one open Alarm. */
function raised(): AlarmRuleState {
  return applyFoodProbeAlarmReadings(noAlarms(), CUTS, port2Lost(0, 30));
}

describe('Food Probe Lost Alarm (#298)', () => {
  it('waits 30 seconds', () => {
    expect(FOOD_PROBE_LOST_MS).toBe(30_000);
  });

  describe('raising', () => {
    it('raises nothing after 29 s without a temperature', () => {
      const state = applyFoodProbeAlarmReadings(noAlarms(), CUTS, [
        reading(0, { 1: 150 }),
        reading(29, { 1: 150 }),
      ]);
      expect(state.alarms).toEqual([]);
    });

    it('raises one at 30 s, on the Reading that makes it 30 s, naming the Port and its Cut', () => {
      const state = applyFoodProbeAlarmReadings(noAlarms(), CUTS, [
        reading(0, { 1: 150 }),
        reading(29, { 1: 150 }),
        reading(30, { 1: 150 }),
        reading(35, { 1: 150 }),
      ]);
      expect(state.alarms).toEqual([
        {
          id: `foodProbeLost:2:${at(30)}`,
          kind: 'foodProbeLost',
          raisedAt: at(30),
          foodPort: 2,
          cutId: 'cut-butt',
        },
      ]);
    });

    it('counts across batches', () => {
      const first = applyFoodProbeAlarmReadings(noAlarms(), CUTS, port2Lost(0, 25));
      expect(first.alarms).toEqual([]);
      const second = applyFoodProbeAlarmReadings(first, CUTS, port2Lost(30, 30));
      expect(second.alarms).toHaveLength(1);
      expect(second.alarms[0].raisedAt).toBe(at(30));
    });

    it('applies Readings oldest first, whatever order they arrive in', () => {
      const state = applyFoodProbeAlarmReadings(noAlarms(), CUTS, port2Lost(0, 30).reverse());
      expect(state.alarms.map(a => a.raisedAt)).toEqual([at(30)]);
    });

    it('never raises one for a Food Port with no Cut', () => {
      const state = applyFoodProbeAlarmReadings(noAlarms(), CUTS, [
        reading(0, { 1: 150, 2: 140 }),
        reading(60, { 1: 150, 2: 140 }),
      ]);
      expect(state.alarms).toEqual([]);
      expect(state.stored).toStrictEqual({});
    });

    it('never raises one when the Cook has no Cuts', () => {
      const state = applyFoodProbeAlarmReadings(noAlarms(), [], [reading(0, {}), reading(60, {})]);
      expect(state.alarms).toEqual([]);
    });

    it('starts the count over when the Port reads again', () => {
      const state = applyFoodProbeAlarmReadings(noAlarms(), CUTS, [
        reading(0, { 1: 150 }),
        reading(20, { 1: 150, 2: 140 }),
        reading(25, { 1: 150 }),
        reading(50, { 1: 150 }),
      ]);
      expect(state.alarms).toEqual([]);
      const later = applyFoodProbeAlarmReadings(state, CUTS, [reading(55, { 1: 150 })]);
      expect(later.alarms.map(a => a.raisedAt)).toEqual([at(55)]);
    });

    it('treats a temperature that is not a finite number as none', () => {
      const bad = { ...reading(0, { 1: 150 }), food2Temp: Number.NaN };
      const state = applyFoodProbeAlarmReadings(noAlarms(), CUTS, [bad, reading(30, { 1: 150 })]);
      expect(state.alarms).toHaveLength(1);
    });

    it('raises one per Food Port, each with its own Cut', () => {
      const state = applyFoodProbeAlarmReadings(noAlarms(), CUTS, [
        reading(0, {}),
        reading(30, {}),
      ]);
      expect(state.alarms.map(a => [a.foodPort, a.cutId])).toEqual([
        [1, 'cut-brisket'],
        [2, 'cut-butt'],
      ]);
    });

    it('raises no second Alarm for a Port while one is open', () => {
      const state = applyFoodProbeAlarmReadings(raised(), CUTS, port2Lost(35, 120));
      expect(state.alarms).toHaveLength(1);
    });

    it('skips a Reading no newer than the newest one seen', () => {
      const state = raised();
      expect(applyFoodProbeAlarmReadings(state, CUTS, [reading(30, { 1: 150, 2: 140 })])).toBe(
        state
      );
    });

    it('skips a Reading no newer than the newest one the Smoker rule saw', () => {
      const smoker = { target: 225, range: 25, readyAt: at(-60) };
      const live = applySmokerAlarmReadings(noAlarms(), smoker, [
        reading(60, { 1: 150, 2: 140 }, 225),
      ]);
      // An old queued batch arriving late, without Port 2.
      const late = applyFoodProbeAlarmReadings(live, CUTS, port2Lost(0, 40));
      expect(late).toBe(live);
    });

    it('skips a late Reading older than one that changed nothing, with no Smoker temperature', () => {
      // Port 2 lost from 0 s; the Reading at 20 s changes no count but is seen.
      const first = applyFoodProbeAlarmReadings(noAlarms(), CUTS, [reading(0, { 1: 150 })]);
      const lost = applyFoodProbeAlarmReadings(first, CUTS, [reading(20, { 1: 150 })]);
      expect(lost.stored.foodSeen).toBe(at(20));
      // A late Reading from 10 s with Port 2 must not start the count over.
      const late = applyFoodProbeAlarmReadings(lost, CUTS, [reading(10, { 1: 150, 2: 140 })]);
      expect(late).toBe(lost);
      const state = applyFoodProbeAlarmReadings(late, CUTS, [reading(30, { 1: 150 })]);
      expect(state.alarms.map(a => a.raisedAt)).toEqual([at(30)]);
    });

    it('skips a late Reading while an Alarm is open, or the Port is reading again', () => {
      // Open since 30 s; 35 s changes nothing but is seen.
      const open = applyFoodProbeAlarmReadings(raised(), CUTS, [reading(35, { 1: 150 })]);
      expect(open.stored.foodSeen).toBe(at(35));
      // A late 33 s with Port 2 must not count as the first Reading back.
      const late = applyFoodProbeAlarmReadings(open, CUTS, [reading(33, { 1: 150, 2: 140 })]);
      expect(late).toBe(open);
      const back = applyFoodProbeAlarmReadings(late, CUTS, [reading(40, { 1: 150, 2: 140 })]);
      expect(openAlarm(back, 'foodProbeLost')).toBeDefined();
      const cleared = applyFoodProbeAlarmReadings(back, CUTS, [reading(45, { 1: 150, 2: 141 })]);
      expect(cleared.alarms[0].clearedAt).toBe(at(45));
      const backStored: AlarmRuleState = {
        alarms: [],
        stored: { foodBackSince: { 2: at(40) }, foodSeen: at(40) },
      };
      expect(
        applyFoodProbeAlarmReadings(backStored, CUTS, [reading(45, { 1: 150, 2: 141 })]).stored
          .foodSeen
      ).toBe(at(45));
    });

    it('writes nothing after a cleared Alarm, or beside an open Smoker Alarm, when nothing is counted', () => {
      const cleared = applyFoodProbeAlarmReadings(raised(), CUTS, [
        reading(35, { 1: 150, 2: 141 }),
        reading(40, { 1: 150, 2: 142 }),
      ]);
      expect(openAlarm(cleared)).toBeUndefined();
      expect(applyFoodProbeAlarmReadings(cleared, CUTS, [reading(45, { 1: 150, 2: 143 })])).toBe(
        cleared
      );
      const smoker: AlarmRuleState = {
        alarms: [{ id: 'smokerOutOfRange:x', kind: 'smokerOutOfRange', raisedAt: at(0) }],
        stored: {},
      };
      expect(applyFoodProbeAlarmReadings(smoker, CUTS, [reading(5, { 1: 150, 2: 140 })])).toBe(
        smoker
      );
    });

    it('writes nothing for Readings that change nothing while nothing is counted', () => {
      const before = noAlarms();
      const state = applyFoodProbeAlarmReadings(before, CUTS, [
        reading(0, { 1: 150, 2: 140 }),
        reading(5, { 1: 151, 2: 141 }),
      ]);
      expect(state).toBe(before);
    });

    it('returns the same state when nothing changed', () => {
      const state = applyFoodProbeAlarmReadings(noAlarms(), CUTS, [reading(0, { 1: 150, 2: 140 })]);
      expect(applyFoodProbeAlarmReadings(state, CUTS, [])).toBe(state);
    });
  });

  describe('clearing', () => {
    it('clears when the Port reads again on two Readings in a row, at the second', () => {
      const state = applyFoodProbeAlarmReadings(raised(), CUTS, [
        reading(35, { 1: 150, 2: 141 }),
        reading(40, { 1: 150, 2: 142 }),
      ]);
      expect(state.alarms[0].clearedAt).toBe(at(40));
      expect(openAlarm(state)).toBeUndefined();
    });

    it('stays open after one Reading with a temperature followed by one without', () => {
      const state = applyFoodProbeAlarmReadings(raised(), CUTS, [
        reading(35, { 1: 150, 2: 141 }),
        reading(40, { 1: 150 }),
        reading(45, { 1: 150, 2: 142 }),
      ]);
      expect(openAlarm(state, 'foodProbeLost')).toBeDefined();
    });

    it('raises a new Alarm when the Port is lost again after clearing', () => {
      const back = applyFoodProbeAlarmReadings(raised(), CUTS, [
        reading(35, { 1: 150, 2: 141 }),
        reading(40, { 1: 150, 2: 142 }),
      ]);
      const again = applyFoodProbeAlarmReadings(back, CUTS, port2Lost(45, 75));
      expect(again.alarms.map(a => a.raisedAt)).toEqual([at(30), at(75)]);
      expect(openAlarm(again)?.raisedAt).toBe(at(75));
    });

    it('clears on the first Reading after its Cut leaves the Port, and drops a half count', () => {
      const moved: FoodPortCut[] = [{ id: 'cut-brisket', foodPort: 1 }];
      const state = applyFoodProbeAlarmReadings(raised(), moved, [reading(35, { 1: 150 })]);
      expect(state.alarms[0].clearedAt).toBe(at(35));
      expect(state.stored).toEqual({ foodSeen: at(35) });
    });

    it('clears when another Cut takes the Port, and counts that Cut from then', () => {
      const swapped: FoodPortCut[] = [
        { id: 'cut-brisket', foodPort: 1 },
        { id: 'cut-ribs', foodPort: 2 },
      ];
      const state = applyFoodProbeAlarmReadings(raised(), swapped, port2Lost(35, 65));
      expect(state.alarms.map(a => [a.cutId, a.raisedAt, a.clearedAt])).toEqual([
        ['cut-butt', at(30), at(35)],
        ['cut-ribs', at(65), undefined],
      ]);
    });

    it('clears when the two Readings back come in separate batches', () => {
      const one = applyFoodProbeAlarmReadings(raised(), CUTS, [reading(35, { 1: 150, 2: 141 })]);
      expect(one.stored).toStrictEqual({ foodBackSince: { 2: at(35) }, foodSeen: at(35) });
      const two = applyFoodProbeAlarmReadings(one, CUTS, [reading(40, { 1: 150, 2: 142 })]);
      expect(two.alarms[0].clearedAt).toBe(at(40));
    });

    it('stores no Food Port fields it has no value for', () => {
      const state = applyFoodProbeAlarmReadings(noAlarms(), CUTS, port2Lost(0, 5));
      expect(state.stored).toStrictEqual({ foodLostSince: { 2: at(0) }, foodSeen: at(5) });
      const smoker = { target: 225, range: 25, readyAt: at(-60) };
      const smokerOnly = applySmokerAlarmReadings(noAlarms(), smoker, [reading(0, {}, 300)]);
      expect(Object.keys(smokerOnly.stored)).not.toContain('foodSeen');
    });

    it('clears only the Alarm of the Port whose Cut left, or that reads again', () => {
      const both = applyFoodProbeAlarmReadings(noAlarms(), CUTS, [reading(0, {}), reading(30, {})]);
      const leftPort2 = applyFoodProbeAlarmReadings(both, [CUTS[0]], [reading(35, {})]);
      expect(leftPort2.alarms.map(a => [a.foodPort, a.clearedAt])).toEqual([
        [1, undefined],
        [2, at(35)],
      ]);
      const port2Back = applyFoodProbeAlarmReadings(both, CUTS, [
        reading(35, { 2: 141 }),
        reading(40, { 2: 142 }),
      ]);
      expect(port2Back.alarms.map(a => [a.foodPort, a.clearedAt])).toEqual([
        [1, undefined],
        [2, at(40)],
      ]);
    });

    it('drops a half count when the Cook stops with no Alarm open', () => {
      const half = applyFoodProbeAlarmReadings(noAlarms(), CUTS, port2Lost(0, 20));
      expect(clearAlarmsOnStop(half, at(22)).stored).toStrictEqual({ foodSeen: at(20) });
      const backOnly: AlarmRuleState = { alarms: [], stored: { foodBackSince: { 2: at(0) } } };
      expect(clearAlarmsOnStop(backOnly, at(22)).stored).toStrictEqual({});
      const smokerHalf: AlarmRuleState = { alarms: [], stored: { insideSince: at(0) } };
      expect(clearAlarmsOnStop(smokerHalf, at(22)).stored).toStrictEqual({});
    });

    it('is cleared by stopping the Cook, not by a Smoker Target change', () => {
      const changed = clearAlarmsOnSmokerTargetChange(raised(), { from: 250, to: 225 }, at(40));
      expect(openAlarm(changed, 'foodProbeLost')).toBeDefined();
      const stopped = clearAlarmsOnStop(raised(), at(40));
      expect(stopped.alarms[0].clearedAt).toBe(at(40));
      expect(stopped.stored).toEqual({ foodSeen: at(30) });
    });

    it('keeps a half count through a Smoker Target change', () => {
      const half = applyFoodProbeAlarmReadings(noAlarms(), CUTS, port2Lost(0, 20));
      const changed = clearAlarmsOnSmokerTargetChange(half, { from: 250, to: 225 }, at(22));
      const state = applyFoodProbeAlarmReadings(changed, CUTS, port2Lost(30, 30));
      expect(state.alarms).toHaveLength(1);
    });
  });

  describe('with the Smoker out of Range rule', () => {
    it('neither rule clears or blocks the other', () => {
      const smoker = { target: 225, range: 25, readyAt: at(-60) };
      const readings: TemperatureReading[] = [];
      for (let s = 0; s <= 120; s += 10) readings.push(reading(s, { 1: 150 }, 300));
      const both = applySmokerAlarmReadings(
        applyFoodProbeAlarmReadings(noAlarms(), CUTS, readings),
        smoker,
        readings
      );
      expect(both.alarms.map(a => a.kind).sort()).toEqual(['foodProbeLost', 'smokerOutOfRange']);
      const back = applySmokerAlarmReadings(both, smoker, [
        reading(130, { 1: 150 }, 225),
        reading(140, { 1: 150 }, 225),
      ]);
      expect(openAlarm(back, 'smokerOutOfRange')).toBeUndefined();
      expect(openAlarm(back, 'foodProbeLost')).toBeDefined();
    });
  });

  describe('Notifications', () => {
    it('is due as soon as it is raised and stops once acknowledged', () => {
      const alarm = raised().alarms[0];
      expect(dueAlarmNotifications(raised(), clock(30))).toEqual([alarm]);
      const acknowledged = acknowledgeAlarm(raised(), alarm.id, at(40))!;
      expect(dueAlarmNotifications(acknowledged, clock(3600))).toEqual([]);
    });

    it('names the Cut and its Food Port, never calling it an alert', () => {
      const alarm = raised().alarms[0];
      const cuts = [{ id: 'cut-butt', name: 'Pork butt' }];
      const text = foodProbeLostText({ alarm, cookName: 'Sunday cook', cuts });
      expect(text).toBe('Sunday cook: Food Probe Lost for Pork butt on Food Port 2');
      expect(text).not.toMatch(/alert/i);
    });

    it('names the Alarm’s own Cut among several', () => {
      const alarm = raised().alarms[0];
      const cuts = [
        { id: 'cut-brisket', name: 'Brisket' },
        { id: 'cut-butt', name: 'Pork butt' },
      ];
      expect(foodProbeLostText({ alarm, cookName: 'Sunday cook', cuts })).toBe(
        'Sunday cook: Food Probe Lost for Pork butt on Food Port 2'
      );
    });

    it('names only the Food Port once the Cut is gone from the Cook', () => {
      const alarm = raised().alarms[0];
      expect(foodProbeLostText({ alarm, cookName: 'Sunday cook', cuts: [] })).toBe(
        'Sunday cook: Food Probe Lost on Food Port 2'
      );
    });
  });
});
