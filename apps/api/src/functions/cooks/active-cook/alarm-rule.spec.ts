import type { TemperatureReading } from '@meatgeekv2/api-interfaces';

import {
  ALARM_CATEGORY,
  ALARM_REPEAT_MS,
  OUT_OF_RANGE_MS,
  acknowledgeAlarm,
  alarmPayload,
  alarmText,
  applySmokerAlarmReadings,
  clearAlarmsOnSmokerTargetChange,
  clearAlarmsOnStop,
  dueAlarmNotifications,
  noAlarms,
  openAlarm,
  recordAlarmNotified,
  type AlarmKind,
  type AlarmRuleState,
  type SmokerWatch,
} from './alarm-rule';

const T0 = Date.parse('2026-12-01T12:00:00.000Z');
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();
const clock = (seconds: number): Date => new Date(T0 + seconds * 1000);

function reading(seconds: number, smokerTemp?: number): TemperatureReading {
  return {
    deviceId: 'dev-1',
    cookId: 'cook-1',
    timestamp: at(seconds),
    ...(smokerTemp !== undefined ? { smokerTemp } : {}),
  };
}

/** Smoker Target 225 ±25, ready since a minute before 0 s. */
const READY: SmokerWatch = { target: 225, range: 25, readyAt: at(-60) };
const PENDING: SmokerWatch = { ...READY, readyAt: undefined };
/** Ready from the Reading at `seconds` on. */
const readyFrom = (seconds: number): SmokerWatch => ({ ...READY, readyAt: at(seconds) });
/** The Owner moves the Smoker Target to 225 from somewhere else. */
const MOVED = { from: 250, to: 225 };

/** Readings every 10 s from `from` to `to` (seconds, inclusive) at `temp`. */
function every10s(from: number, to: number, temp: number): TemperatureReading[] {
  const out: TemperatureReading[] = [];
  for (let s = from; s <= to; s += 10) out.push(reading(s, temp));
  return out;
}

/** The state after an excursion to 300 °F from 0 s to 120 s: one open Alarm. */
function raised(): AlarmRuleState {
  return applySmokerAlarmReadings(noAlarms(), READY, every10s(0, 120, 300));
}

describe('Smoker out of Range Alarm (#296)', () => {
  it('uses a 2-minute excursion and a 2-minute repeat', () => {
    expect(OUT_OF_RANGE_MS).toBe(120_000);
    expect(ALARM_REPEAT_MS).toBe(120_000);
  });

  describe('raising', () => {
    it('raises nothing before Smoker Ready, however long the Smoker is out', () => {
      const state = applySmokerAlarmReadings(noAlarms(), PENDING, every10s(0, 600, 300));
      expect(state.alarms).toEqual([]);
    });

    it('counts only from the Reading that made Smoker Ready ready, in the same batch', () => {
      // Warm-up at 150 °F until 130 s; ready at 140 s; out again from 150 s.
      const batch = [...every10s(0, 130, 150), reading(140, 225), ...every10s(150, 260, 300)];
      const state = applySmokerAlarmReadings(noAlarms(), readyFrom(140), batch);
      expect(state.alarms).toHaveLength(0);
      const later = applySmokerAlarmReadings(state, readyFrom(140), [reading(270, 300)]);
      expect(openAlarm(later)?.raisedAt).toBe(at(270));
    });

    it('raises nothing on a Cook with no Smoker Target', () => {
      const watch: SmokerWatch = { target: undefined, range: 25, readyAt: at(-60) };
      const state = applySmokerAlarmReadings(noAlarms(), watch, every10s(0, 600, 300));
      expect(state.alarms).toEqual([]);
    });

    it('raises nothing on a 1:59 excursion', () => {
      const out = [reading(0, 300), reading(60, 300), reading(119, 300)];
      const state = applySmokerAlarmReadings(noAlarms(), READY, [...out, reading(125, 225)]);
      expect(state.alarms).toEqual([]);
      expect(openAlarm(state)).toBeUndefined();
    });

    it('raises one Alarm at 2:00, on the Reading that makes it 2 minutes', () => {
      const state = raised();
      expect(state.alarms).toEqual([
        {
          id: `smokerOutOfRange:${at(120)}`,
          kind: 'smokerOutOfRange',
          raisedAt: at(120),
          temperature: 300,
        },
      ]);
    });

    it('raises one Alarm only, however long the Smoker stays out', () => {
      const state = applySmokerAlarmReadings(raised(), READY, every10s(130, 900, 300));
      expect(state.alarms).toHaveLength(1);
    });

    it('counts below the Smoker Range as out too; both edges are inside', () => {
      const low = applySmokerAlarmReadings(noAlarms(), READY, every10s(0, 120, 150));
      expect(low.alarms).toHaveLength(1);
      const edges = applySmokerAlarmReadings(noAlarms(), READY, [
        ...every10s(0, 60, 250),
        ...every10s(70, 300, 200),
      ]);
      expect(edges.alarms).toEqual([]);
    });

    it('starts the 2 minutes over after a Reading inside', () => {
      const state = applySmokerAlarmReadings(noAlarms(), READY, [
        ...every10s(0, 100, 300),
        reading(110, 225),
        ...every10s(120, 220, 300),
      ]);
      expect(state.alarms).toEqual([]);
    });

    it('ignores a Reading without a Smoker Probe temperature', () => {
      const state = applySmokerAlarmReadings(noAlarms(), READY, [
        reading(0, 300),
        reading(60),
        reading(120, 300),
      ]);
      expect(state.alarms).toHaveLength(1);
    });

    it('applies Readings oldest first and skips a Reading already seen', () => {
      const shuffled = [reading(120, 300), reading(0, 300), reading(60, 300)];
      const once = applySmokerAlarmReadings(noAlarms(), READY, shuffled);
      expect(once.alarms).toHaveLength(1);
      // Redelivered: an inside Reading from before cannot break the Alarm's clear run.
      const again = applySmokerAlarmReadings(once, READY, [reading(60, 225), reading(61, 225)]);
      expect(again).toBe(once);
    });

    it('returns the same state when nothing changed', () => {
      const state = noAlarms();
      expect(applySmokerAlarmReadings(state, READY, [])).toBe(state);
    });
  });

  describe('clearing', () => {
    it('clears when the Smoker Probe is back inside on two Readings in a row', () => {
      const one = applySmokerAlarmReadings(raised(), READY, [reading(130, 225)]);
      expect(openAlarm(one)).toBeDefined();
      const two = applySmokerAlarmReadings(one, READY, [reading(140, 225)]);
      expect(openAlarm(two)).toBeUndefined();
      expect(two.alarms[0].clearedAt).toBe(at(140));
    });

    it('does not clear on two inside Readings with one outside between them', () => {
      const state = applySmokerAlarmReadings(raised(), READY, [
        reading(130, 225),
        reading(140, 300),
        reading(150, 225),
      ]);
      expect(openAlarm(state)).toBeDefined();
    });

    it('keeps the cleared Alarm as history, and leaving again raises a new one', () => {
      const cleared = applySmokerAlarmReadings(raised(), READY, [
        reading(130, 225),
        reading(140, 225),
      ]);
      const again = applySmokerAlarmReadings(cleared, READY, every10s(150, 270, 300));
      expect(again.alarms).toHaveLength(2);
      expect(again.alarms[0].clearedAt).toBe(at(140));
      expect(openAlarm(again)?.raisedAt).toBe(at(270));
    });

    it('clears an open Alarm when the Smoker Target changes', () => {
      const state = clearAlarmsOnSmokerTargetChange(raised(), MOVED, at(200));
      expect(openAlarm(state)).toBeUndefined();
      expect(state.alarms[0].clearedAt).toBe(at(200));
    });

    it('keeps the Alarm open when the Owner sets the current Smoker Target again', () => {
      const state = raised();
      const same = clearAlarmsOnSmokerTargetChange(state, { from: 225, to: 225 }, at(200));
      expect(same).toBe(state);
      expect(dueAlarmNotifications(same, clock(200))).toHaveLength(1);
    });

    it('leaves an open Alarm of another kind to its own rule', () => {
      // A kind from a later slice; the Smoker paths must not touch it.
      const other = { id: 'other:x', kind: 'other' as AlarmKind, raisedAt: at(0), temperature: 0 };
      const start: AlarmRuleState = { alarms: [other], stored: {} };
      const smoker = applySmokerAlarmReadings(start, READY, every10s(0, 120, 300));
      expect(smoker.alarms.map(a => a.kind)).toEqual(['other', 'smokerOutOfRange']);
      const back = applySmokerAlarmReadings(smoker, READY, [reading(130, 225), reading(140, 225)]);
      expect(back.alarms[0].clearedAt).toBeUndefined();
      expect(back.alarms[1].clearedAt).toBe(at(140));
      const changed = clearAlarmsOnSmokerTargetChange(smoker, MOVED, at(150));
      expect(changed.alarms[0].clearedAt).toBeUndefined();
      expect(openAlarm(changed, 'smokerOutOfRange')).toBeUndefined();
      const stopped = clearAlarmsOnStop(smoker, at(160));
      expect(stopped.alarms.every(a => a.clearedAt === at(160))).toBe(true);
    });

    it('drops a half-counted excursion when the Smoker Target changes', () => {
      const half = applySmokerAlarmReadings(noAlarms(), READY, every10s(0, 100, 300));
      const changed = clearAlarmsOnSmokerTargetChange(half, MOVED, at(105));
      // Smoker Ready is pending after a change; once ready again the count starts over.
      const after = applySmokerAlarmReadings(changed, readyFrom(110), every10s(110, 200, 300));
      expect(after.alarms).toEqual([]);
    });

    it('clears on a cleared Smoker Target, and raises a new Alarm once set and ready again', () => {
      const cleared = clearAlarmsOnSmokerTargetChange(
        raised(),
        { from: 225, to: undefined },
        at(130)
      );
      const none: SmokerWatch = { target: undefined, range: 25, readyAt: undefined };
      const idle = applySmokerAlarmReadings(cleared, none, every10s(140, 400, 300));
      expect(idle.alarms).toHaveLength(1);
      const setAgain = clearAlarmsOnSmokerTargetChange(idle, { from: undefined, to: 225 }, at(405));
      const warming = applySmokerAlarmReadings(setAgain, PENDING, every10s(410, 600, 300));
      expect(openAlarm(warming)).toBeUndefined();
      const again = applySmokerAlarmReadings(warming, readyFrom(610), every10s(610, 730, 300));
      expect(again.alarms).toHaveLength(2);
      expect(openAlarm(again)?.raisedAt).toBe(at(730));
    });

    it('clears an open Alarm when the Cook stops', () => {
      const state = clearAlarmsOnStop(raised(), at(300));
      expect(openAlarm(state)).toBeUndefined();
      expect(state.alarms[0].clearedAt).toBe(at(300));
    });

    it('leaves a state with no open Alarm as it is', () => {
      const state = noAlarms();
      expect(clearAlarmsOnStop(state, at(1))).toBe(state);
    });
  });

  describe('Notifications', () => {
    it('is due as soon as it is raised', () => {
      expect(dueAlarmNotifications(raised(), clock(120))).toEqual([raised().alarms[0]]);
    });

    it('repeats every 2 minutes until acknowledged', () => {
      const alarm = raised().alarms[0];
      const notified = recordAlarmNotified(raised(), alarm.id, clock(121));
      expect(dueAlarmNotifications(notified, clock(240))).toEqual([]);
      expect(dueAlarmNotifications(notified, clock(241))).toEqual([alarm]);
      const twice = recordAlarmNotified(notified, alarm.id, clock(241));
      expect(dueAlarmNotifications(twice, clock(360))).toEqual([]);
      expect(dueAlarmNotifications(twice, clock(361))).toEqual([alarm]);
    });

    it('repeats without a new Reading: only the clock moves', () => {
      const notified = recordAlarmNotified(raised(), raised().alarms[0].id, clock(120));
      expect(dueAlarmNotifications(notified, clock(3600))).toHaveLength(1);
    });

    it('stops repeating once acknowledged, while the Alarm is still open', () => {
      const alarm = raised().alarms[0];
      const notified = recordAlarmNotified(raised(), alarm.id, clock(121));
      const acknowledged = acknowledgeAlarm(notified, alarm.id, at(130));
      expect(acknowledged?.alarms[0].acknowledgedAt).toBe(at(130));
      expect(openAlarm(acknowledged!)).toBeDefined();
      expect(dueAlarmNotifications(acknowledged!, clock(3600))).toEqual([]);
    });

    it('sends nothing once cleared, by a return to Range or a stopped Cook', () => {
      const stopped = clearAlarmsOnStop(raised(), at(130));
      expect(dueAlarmNotifications(stopped, clock(3600))).toEqual([]);
      const back = applySmokerAlarmReadings(raised(), READY, [
        reading(130, 225),
        reading(140, 225),
      ]);
      expect(dueAlarmNotifications(back, clock(3600))).toEqual([]);
    });

    it('acknowledges only an open, unacknowledged Alarm', () => {
      const alarm = raised().alarms[0];
      expect(acknowledgeAlarm(raised(), 'nope', at(130))).toBeUndefined();
      const once = acknowledgeAlarm(raised(), alarm.id, at(130))!;
      expect(acknowledgeAlarm(once, alarm.id, at(140))).toBe(once);
      const cleared = clearAlarmsOnStop(raised(), at(130));
      expect(acknowledgeAlarm(cleared, alarm.id, at(140))).toBe(cleared);
    });

    it('is a time-sensitive push the app can acknowledge, never called an alert', () => {
      const alarm = { ...raised().alarms[0], temperature: 300 };
      const text = alarmText({
        alarm,
        cookName: 'Sunday brisket',
        target: 225,
        unit: 'fahrenheit',
      });
      expect(text).toBe('Sunday brisket: Smoker out of Range at 300 °F (target 225 °F)');
      expect(alarmText({ alarm, cookName: 'Sunday brisket', target: 225, unit: 'celsius' })).toBe(
        'Sunday brisket: Smoker out of Range at 148.9 °C (target 107.2 °C)'
      );
      expect(text).not.toMatch(/alert/i);
      expect(ALARM_CATEGORY).not.toMatch(/alert/i);
      expect(alarmPayload('cook-1', alarm, text)).toEqual({
        aps: {
          alert: { title: text },
          sound: 'default',
          'interruption-level': 'time-sensitive',
          'thread-id': 'cook-1',
          category: ALARM_CATEGORY,
        },
        cookId: 'cook-1',
        alarmId: alarm.id,
      });
      expect(ALARM_CATEGORY).toBe('ALARM_RAISED');
    });
  });
});
