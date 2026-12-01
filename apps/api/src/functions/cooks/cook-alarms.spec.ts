import type { StoredCookDocument } from '../../shared/cosmos/cooks-repository';
import type { Alarm } from './alarm-rule';
import { alarmFields, alarmStateOf, alarmsOnStop } from './cook-alarms';
import { smokerTargetChange } from './cook-smoker';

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

  it('clears the open Alarm on a stop', () => {
    const cook = cookWith({ alarms: [OPEN] });
    expect(alarmsOnStop(cook, '2026-12-01T13:00:00.000Z').alarms).toEqual([
      { ...OPEN, clearedAt: '2026-12-01T13:00:00.000Z' },
    ]);
  });
});
