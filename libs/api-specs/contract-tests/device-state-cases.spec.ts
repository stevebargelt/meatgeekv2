import { LIVE_WINDOW_INTERVALS } from '../src';
import {
  type DeviceStateCase,
  deviceStateCases,
  deviceStateCasesWindow,
} from '../src/device-state-cases';

// #967: the shared table of Device state cases (device-state/cases.json). The
// API, the web and iOS each test their Device state judgement over it; these
// checks keep the table itself whole, and hold it to the cases #967 asks for.
describe('the shared table of Device state cases (#967)', () => {
  const cases = deviceStateCases();
  const window = (row: DeviceStateCase): number => LIVE_WINDOW_INTERVALS * row.readingIntervalS;

  it("was written for the contract's Live window", () => {
    // The badge texts spell the ages out ("1 min 31 s"), so a new window means
    // rewriting them; this fails until the table's stamp is changed with them.
    expect(deviceStateCasesWindow()).toBe(LIVE_WINDOW_INTERVALS);
  });

  it('names every row once', () => {
    const names = cases.map(row => row.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('starts each badge with its state and ends it with the Reading', () => {
    const word = { live: 'Live', online: 'Online', offline: 'Offline' } as const;
    for (const row of cases) {
      const reading = row.readingAgeS === null ? 'no Readings yet' : 'last Reading [^·]+ ago';
      expect(`${row.name}: ${row.badge}`).toMatch(new RegExp(`: ${word[row.state]} · ${reading}$`));
    }
  });

  it.each([
    ['exactly the window', (row: DeviceStateCase) => row.readingAgeS === window(row)],
    ['one second past the window', (row: DeviceStateCase) => row.readingAgeS === window(row) + 1],
    ['a 5 s interval', (row: DeviceStateCase) => row.readingIntervalS === 5],
    ['a 30 s interval', (row: DeviceStateCase) => row.readingIntervalS === 30],
    ['no Reading, connected', (row: DeviceStateCase) => row.readingAgeS === null && row.connected],
    [
      'no Reading, not connected',
      (row: DeviceStateCase) => row.readingAgeS === null && !row.connected,
    ],
    [
      'a connected Device past the window',
      (row: DeviceStateCase) =>
        row.connected && row.readingAgeS !== null && row.readingAgeS > window(row),
    ],
    [
      'a Device that is not connected past the window',
      (row: DeviceStateCase) =>
        !row.connected && row.readingAgeS !== null && row.readingAgeS > window(row),
    ],
  ])('has a row for %s', (_what, matches) => {
    expect(cases.some(matches)).toBe(true);
  });

  it('has the boundary and one second past it at both a 5 s and a 30 s interval', () => {
    for (const interval of [5, 30]) {
      const at = cases.filter(row => row.readingIntervalS === interval);
      expect(at.some(row => row.readingAgeS === window(row))).toBe(true);
      expect(at.some(row => row.readingAgeS === window(row) + 1)).toBe(true);
    }
  });
});
