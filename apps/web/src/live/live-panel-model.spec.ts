import { LIVE_WINDOW_INTERVALS } from '@meatgeekv2/api-specs';
import { deviceStateCases } from '@meatgeekv2/api-specs/device-state-cases';
import {
  type DeviceRead,
  type LivePanelInput,
  REREAD_DEVICE_MS,
  livePanel,
} from './live-panel-model';

const T0 = Date.parse('2026-11-20T15:00:00.000Z');

/** The time `s` seconds after T0 (before it, when negative), as ISO. */
const at = (s: number) => new Date(T0 + s * 1000).toISOString();

/** Connected, a Reading 2 s old at a 30 s interval, the Device last read at T0 while not Live. */
function input(overrides: Partial<LivePanelInput> = {}): LivePanelInput {
  return {
    connection: 'connected',
    latestReadingAt: at(-2),
    readingIntervalS: 30,
    reportedState: 'online',
    liveWindowIntervals: LIVE_WINDOW_INTERVALS,
    now: T0,
    deviceRead: { at: T0, live: false },
    ...overrides,
  };
}

// #956: the shared table of Device state cases (libs/api-specs/device-state),
// the same rows the API is held to (iOS joins with #957). A row's `connected` is what IoT
// Hub says, so it is what GET /devices/{id} reported; the panel's own
// SignalR connection is up.
describe('the live panel model over the shared table of Device state cases (#956)', () => {
  it.each(deviceStateCases().map(row => [row.name, row] as const))('%s', (_name, row) => {
    const view = livePanel(
      input({
        latestReadingAt: row.readingAgeS === null ? undefined : at(-row.readingAgeS),
        readingIntervalS: row.readingIntervalS,
        reportedState: row.connected ? 'online' : 'offline',
      })
    );
    expect({ state: view.state, badge: view.badge }).toEqual({
      state: row.state,
      badge: row.badge,
    });
  });
});

describe('the live panel model (#956)', () => {
  it("says the app's own connection while it is not connected, whatever the Device", () => {
    expect(livePanel(input({ connection: 'connecting' }))).toMatchObject({
      state: 'connecting',
      badge: 'Connecting…',
    });
    expect(livePanel(input({ connection: 'reconnecting' }))).toMatchObject({
      state: 'reconnecting',
      badge: 'Reconnecting…',
    });
    expect(livePanel(input({ connection: 'signed-out' }))).toMatchObject({
      state: 'signed-out',
      badge: 'Sign in again',
    });
  });

  it('is Status unknown until the Device has been read, with the Reading age when there is one', () => {
    const old = input({ latestReadingAt: at(-600), reportedState: undefined });
    expect(livePanel(old)).toMatchObject({
      state: 'unknown',
      badge: 'Status unknown · last Reading 10 min 0 s ago',
    });
    expect(
      livePanel(input({ latestReadingAt: undefined, reportedState: undefined }))
    ).toMatchObject({
      state: 'unknown',
      badge: 'Status unknown',
    });
  });

  it('is Live from a fresh Reading before the Device has been read', () => {
    expect(livePanel(input({ reportedState: undefined })).state).toBe('live');
  });

  it("never takes Live from GET /devices/{id}: Live is the Reading on screen's", () => {
    const view = livePanel(input({ latestReadingAt: at(-600), reportedState: 'live' }));
    expect(view.state).toBe('unknown');
  });

  it('uses a 30 s interval (Live for 90 s) when the Device sets none', () => {
    const none = (ageS: number) =>
      livePanel(input({ latestReadingAt: at(-ageS), readingIntervalS: undefined })).state;
    expect(none(90)).toBe('live');
    expect(none(91)).toBe('online');
  });

  it("reads the window from its input: the contract's, not a copy", () => {
    const wide = livePanel(input({ latestReadingAt: at(-150), liveWindowIntervals: 5 }));
    expect(wide.state).toBe('live');
    const narrow = livePanel(input({ latestReadingAt: at(-31), liveWindowIntervals: 1 }));
    expect(narrow.state).toBe('online');
  });

  it("gives the Reading's age, never below 0, and none without a Reading", () => {
    expect(livePanel(input({ latestReadingAt: at(-75) })).readingAgeMs).toBe(75_000);
    expect(livePanel(input({ latestReadingAt: at(3) })).readingAgeMs).toBe(0);
    expect(livePanel(input({ latestReadingAt: undefined })).readingAgeMs).toBeUndefined();
  });
});

// #297: while Live the panel never reads the Device again; once it stops being
// Live it reads at once, then every 30 s while it is not Live.
describe("the live panel model's re-read pacing (#956)", () => {
  /** The Device read after the model sees T0 + `nowS` s, with a Reading at T0 + `readingAtS` s (none when undefined), from `deviceRead`. */
  const next = (deviceRead: DeviceRead, nowS: number, readingAtS: number | undefined) =>
    livePanel(
      input({
        now: T0 + nowS * 1000,
        latestReadingAt: readingAtS === undefined ? undefined : at(readingAtS),
        deviceRead,
      })
    ).deviceRead;

  it('reads every 30 s while not Live, and not in between', () => {
    expect(REREAD_DEVICE_MS).toBe(30_000);
    const first: DeviceRead = { at: T0, live: false };
    expect(next(first, 29, undefined)).toBe(first);
    expect(next(first, 30, undefined)).toEqual({ at: T0 + 30_000, live: false });
    expect(next(first, 45, undefined)).toEqual({ at: T0 + 45_000, live: false });
  });

  it('never reads while Live, however long it stays Live', () => {
    const first: DeviceRead = { at: T0, live: false };
    const live = next(first, 1, 0);
    expect(live).toEqual({ at: T0, live: true });
    expect(next(live, 600, 590)).toBe(live);
  });

  it('reads as soon as the Device stops being Live, even within 30 s of the last read', () => {
    const live: DeviceRead = { at: T0, live: true };
    // A Reading at T0 is Live until T0 + 90 s at a 30 s interval.
    expect(next(live, 90, 0)).toBe(live);
    expect(next(live, 91, 0)).toEqual({ at: T0 + 91_000, live: false });
    const justRead: DeviceRead = { at: T0 + 80_000, live: true };
    expect(next(justRead, 91, 0)).toEqual({ at: T0 + 91_000, live: false });
  });

  it('then reads again 30 s after that read while still not Live', () => {
    const stopped: DeviceRead = { at: T0 + 91_000, live: false };
    expect(next(stopped, 120, 0)).toBe(stopped);
    expect(next(stopped, 121, 0)).toEqual({ at: T0 + 121_000, live: false });
  });

  it('paces by the Live judgement, whatever the app connection says', () => {
    const live: DeviceRead = { at: T0, live: true };
    const view = livePanel(
      input({
        connection: 'reconnecting',
        now: T0 + 91_000,
        latestReadingAt: at(0),
        deviceRead: live,
      })
    );
    expect(view.deviceRead).toEqual({ at: T0 + 91_000, live: false });
  });
});
