import type { StoredCookDocument } from '../../../shared/cosmos/cooks-repository';
import type { Alarm } from './alarm-rule';
import type { TemperatureReading } from '@meatgeekv2/api-interfaces';

import {
  alarmFields,
  alarmStateOf,
  alarmsAfterReadings,
  alarmsOnSmokerTargetChange,
  alarmsOnStop,
} from './cook-alarms';
import { smokerStateOf, smokerTargetChange } from './cook-smoker';
import { applySmokerReadings } from './smoker-rule';

const OPEN: Alarm = {
  id: 'smokerOutOfRange:2026-12-01T12:02:00.000Z',
  kind: 'smokerOutOfRange',
  raisedAt: '2026-12-01T12:02:00.000Z',
  temperature: 300,
};

function cookWith(fields: Partial<StoredCookDocument>): StoredCookDocument {
  return {
    id: 'cook-1',
    userId: 'owner-a',
    deviceId: 'smoker-a',
    name: 'Sunday brisket',
    status: 'active',
    startTime: '2026-12-01T11:00:00.000Z',
    targetTemps: { grill: 225 },
    ...fields,
  } as StoredCookDocument;
}

describe('cook Alarms (#296)', () => {
  it('reads a cook stored before #296 as having no Alarms, and writes none for it', () => {
    const state = alarmStateOf(cookWith({}));
    expect(state).toEqual({ alarms: [], stored: {} });
    expect(alarmFields(state)).toEqual({ alarms: undefined, alarmsStored: undefined });
  });

  it('clears the open Alarm when the Smoker Target changes', () => {
    const cook = cookWith({ alarms: [OPEN], alarmsStored: { seen: OPEN.raisedAt } });
    const fields = smokerTargetChange(cook, 250, '2026-12-01T12:05:00.000Z');
    expect(fields?.alarms).toEqual([{ ...OPEN, clearedAt: '2026-12-01T12:05:00.000Z' }]);
    expect(fields?.alarmsStored).toEqual({ seen: OPEN.raisedAt });
  });

  it('writes nothing for the Alarms when the Smoker Target is set to the current one', () => {
    const cook = cookWith({ alarms: [OPEN] });
    expect(smokerTargetChange(cook, 225, '2026-12-01T12:05:00.000Z')).toBeUndefined();
  });

  it('keeps the open Alarm when the Smoker Target is set to the current one, and clears it on a clear', () => {
    const cook = cookWith({ alarms: [OPEN] });
    const at = '2026-12-01T12:05:00.000Z';
    expect(alarmsOnSmokerTargetChange(cook, 225, at).alarms).toEqual([OPEN]);
    expect(alarmsOnSmokerTargetChange(cook, undefined, at).alarms).toEqual([
      { ...OPEN, clearedAt: at },
    ]);
  });

  it('counts only Readings from Smoker Ready on, in the batch that made it ready', () => {
    const smoker = smokerStateOf(cookWith({}));
    const t = (s: number): string =>
      new Date(Date.parse('2026-12-01T12:00:00.000Z') + s * 1000).toISOString();
    const readings: TemperatureReading[] = [0, 60, 130, 140, 150].map((s, i) => ({
      deviceId: 'smoker-a',
      cookId: 'cook-1',
      timestamp: t(s),
      smokerTemp: i < 3 ? 150 : 225,
    }));
    const after = applySmokerReadings(smoker, readings);
    expect(after.smokerReady.state).toBe('ready');
    const alarms = alarmsAfterReadings(alarmStateOf(cookWith({})), after, true, [], readings);
    expect(alarms.alarms).toEqual([]);
  });

  it('raises Food Probe Lost for a Food Port that has a Cut (#298)', () => {
    const smoker = smokerStateOf(cookWith({}));
    const t = (s: number): string =>
      new Date(Date.parse('2026-12-01T12:00:00.000Z') + s * 1000).toISOString();
    const readings: TemperatureReading[] = [0, 30].map(s => ({
      deviceId: 'smoker-a',
      cookId: 'cook-1',
      timestamp: t(s),
      smokerTemp: 150,
      food1Temp: 140,
    }));
    const alarms = alarmsAfterReadings(
      alarmStateOf(cookWith({})),
      smoker,
      false,
      [
        { id: 'cut-a', foodPort: 1 },
        { id: 'cut-b', foodPort: 3 },
      ],
      readings
    );
    expect(alarms.alarms.map(a => [a.kind, a.foodPort, a.cutId, a.raisedAt])).toEqual([
      ['foodProbeLost', 3, 'cut-b', t(30)],
    ]);
  });

  it('clears the open Alarm on a stop', () => {
    const cook = cookWith({ alarms: [OPEN] });
    expect(alarmsOnStop(cook, '2026-12-01T13:00:00.000Z').alarms).toEqual([
      { ...OPEN, clearedAt: '2026-12-01T13:00:00.000Z' },
    ]);
  });
});
