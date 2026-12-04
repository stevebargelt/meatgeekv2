import {
  DEVICE_SILENT_MS,
  checkDeviceSilent,
  deviceSilentReadingArrived,
  noDeviceSilence,
  notLiveSince,
  openDeviceSilentAlarm,
  type DeviceSilentState,
  type DeviceSilentWatch,
} from './device-silent-rule';
import { liveWindowMs } from '../../devices/device-state';

const T0 = Date.parse('2026-12-02T12:00:00.000Z');
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();
const clock = (seconds: number): Date => new Date(T0 + seconds * 1000);

/** A Cook started at 0 s, on a Device with a 5 s interval (Live for 15 s). */
const WATCH: DeviceSilentWatch = { startedAt: at(0), liveWindowMs: liveWindowMs(5) };

/** Heard at 0 s: Live until 15 s, so silent for 2 minutes at 135 s. */
const heard = (): DeviceSilentState => deviceSilentReadingArrived(noDeviceSilence(), clock(0));

describe('Device Silent Alarm (#297)', () => {
  it('waits 2 minutes', () => {
    expect(DEVICE_SILENT_MS).toBe(120_000);
  });

  it('is not raised at 1:59 not Live', () => {
    const state = heard();
    expect(checkDeviceSilent(state, WATCH, clock(15 + 119))).toBe(state);
  });

  it('is raised at 2:00 not Live, at the server clock', () => {
    const state = checkDeviceSilent(heard(), WATCH, clock(15 + 120));
    expect(state.alarms).toEqual([
      { id: `deviceSilent:${at(135)}`, kind: 'deviceSilent', raisedAt: at(135) },
    ]);
    expect(state.heardAt).toBe(at(0));
  });

  it('counts from the Cook start when nothing was heard', () => {
    expect(notLiveSince(noDeviceSilence(), WATCH)).toBe(T0);
    expect(checkDeviceSilent(noDeviceSilence(), WATCH, clock(119)).alarms).toEqual([]);
    expect(openDeviceSilentAlarm(checkDeviceSilent(noDeviceSilence(), WATCH, clock(120)))).toEqual(
      expect.objectContaining({ raisedAt: at(120) })
    );
  });

  it('counts from the Cook start when last heard long before it', () => {
    const before = deviceSilentReadingArrived(noDeviceSilence(), clock(-3600));
    expect(notLiveSince(before, WATCH)).toBe(T0);
    expect(checkDeviceSilent(before, WATCH, clock(119))).toBe(before);
  });

  it("uses the Device's Live window", () => {
    const slow = { ...WATCH, liveWindowMs: liveWindowMs(30) };
    expect(checkDeviceSilent(heard(), slow, clock(90 + 119)).alarms).toEqual([]);
    expect(checkDeviceSilent(heard(), slow, clock(90 + 120)).alarms).toHaveLength(1);
  });

  it('raises one Alarm at a time', () => {
    const raised = checkDeviceSilent(heard(), WATCH, clock(135));
    expect(checkDeviceSilent(raised, WATCH, clock(600))).toBe(raised);
  });

  it('clears when a Reading arrives, at its arrival', () => {
    const raised = checkDeviceSilent(heard(), WATCH, clock(135));
    const cleared = deviceSilentReadingArrived(raised, clock(200));
    expect(openDeviceSilentAlarm(cleared)).toBeUndefined();
    expect(cleared.alarms).toEqual([{ ...raised.alarms[0], clearedAt: at(200) }]);
    expect(cleared.heardAt).toBe(at(200));
  });

  it('a late, buffered Reading clears it and is not silent again until 2 minutes after its arrival', () => {
    const raised = checkDeviceSilent(heard(), WATCH, clock(135));
    // The arrival is what counts, so a Reading stamped back at 30 s clears it at 300 s.
    const cleared = deviceSilentReadingArrived(raised, clock(300));
    expect(checkDeviceSilent(cleared, WATCH, clock(300 + 15 + 119))).toBe(cleared);
    const again = checkDeviceSilent(cleared, WATCH, clock(300 + 15 + 120));
    expect(again.alarms).toHaveLength(2);
    expect(openDeviceSilentAlarm(again)?.raisedAt).toBe(at(435));
    expect(again.alarms[0].clearedAt).toBe(at(300));
  });

  it('a Reading clears only the open Alarm, not one already cleared', () => {
    const raised = checkDeviceSilent(heard(), WATCH, clock(135));
    const again = checkDeviceSilent(
      deviceSilentReadingArrived(raised, clock(200)),
      WATCH,
      clock(200 + 15 + 120)
    );
    const cleared = deviceSilentReadingArrived(again, clock(400));
    expect(cleared.alarms.map(a => a.clearedAt)).toEqual([at(200), at(400)]);
  });

  it('keeps an acknowledged Alarm until a Reading clears it', () => {
    const raised = checkDeviceSilent(heard(), WATCH, clock(135));
    const acknowledged: DeviceSilentState = {
      ...raised,
      alarms: [{ ...raised.alarms[0], acknowledgedAt: at(140) }],
    };
    expect(checkDeviceSilent(acknowledged, WATCH, clock(400))).toBe(acknowledged);
    expect(deviceSilentReadingArrived(acknowledged, clock(401)).alarms).toEqual([
      { ...raised.alarms[0], acknowledgedAt: at(140), clearedAt: at(401) },
    ]);
  });

  it('changes nothing for an arrival no later than the one recorded', () => {
    const state = heard();
    expect(deviceSilentReadingArrived(state, clock(0))).toBe(state);
    expect(deviceSilentReadingArrived(state, clock(-1))).toBe(state);
  });

  it('does not mutate its arguments', () => {
    const state = heard();
    const snapshot = JSON.parse(JSON.stringify(state));
    checkDeviceSilent(state, WATCH, clock(600));
    deviceSilentReadingArrived(state, clock(600));
    expect(state).toEqual(snapshot);
  });
});
