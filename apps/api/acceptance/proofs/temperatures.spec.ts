/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import temperaturesGroup from './temperatures.proof';
import { REQUEST_CHARGE_HEADER } from '../../src/shared/cosmos/request-charge';
import {
  RU,
  TEMPERATURE_ROUTES,
  TemperatureRoute,
  USER_ROUTES,
  escape,
  currentStub,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  runAgainstStub,
  stub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('live acceptance runner (against an in-process stub)', () => {
  /** HAR-44: the telemetry round-trip reads both temperatures routes too;
   *  HAR-45: the telemetry volume group reads history only; HAR-67: the
   *  isolation group reads current, as the peer; HAR-68: so does the twin
   *  group, as the owner. #688: the history cookId group reads both. */
  const temperatureGroups = (route: TemperatureRoute): string[] => [
    'FAIL temperatures ›',
    'FAIL telemetry round-trip ›',
    'FAIL history cookId ›',
    ...(route === 'GET /temperatures/history'
      ? ['FAIL telemetry volume ›']
      : // HAR-142: the release group reads the released device's current
        // reading as its old owner.
        ['FAIL device release ›', 'FAIL signalr isolation ›', 'FAIL device twin ›']),
  ];

  it.each(TEMPERATURE_ROUTES)(
    '(b) exits non-zero and names %s when it returns a wrong status',
    async route => {
      const result = await runAgainstStub({ failRoute: { route, status: 503 } });

      expect(result.exitCode).not.toBe(0);
      expect(result.failures).toHaveLength(temperatureGroups(route).length);
      temperatureGroups(route).forEach(group => {
        const failure = result.failures.find(line => line.startsWith(group));
        expect(failure).toMatch(new RegExp(`${escape(route)}( \\(peer\\))? → 503`));
      });
    }
  );

  it.each([
    // Every answer NO_READINGS: the unowned-device proof must fail.
    ['NO_READINGS', 'DEVICE_NOT_FOUND'],
    // Every answer DEVICE_NOT_FOUND: the registered-device proof must fail.
    ['DEVICE_NOT_FOUND', 'NO_READINGS'],
  ])(
    '(b) exits non-zero when GET /temperatures/current always answers 404 %s',
    async (answered, expected) => {
      const result = await runAgainstStub({ temperatureErrorCode: answered });

      expect(result.exitCode).not.toBe(0);
      const failures = result.failures.filter(line => line.startsWith('FAIL temperatures ›'));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain('GET /temperatures/current/{deviceId} → 404');
      expect(failures[0]).toContain(`body.error is "${answered}", not ${expected}`);
      // HAR-67: the peer's read of the simulated device must be DEVICE_NOT_FOUND too.
      const isolation = result.failures.filter(line => line.startsWith('FAIL signalr isolation ›'));
      expect(isolation).toHaveLength(answered === 'DEVICE_NOT_FOUND' ? 0 : 1);
      // HAR-142: so must the old owner's read of a released device.
      const release = result.failures.filter(line => line.startsWith('FAIL device release ›'));
      expect(release).toHaveLength(answered === 'DEVICE_NOT_FOUND' ? 0 : 1);
      expect(result.failures).toHaveLength(failures.length + isolation.length + release.length);
    }
  );

  it.each([
    [
      'still has the pre-HAR-75 total and offset',
      { readings: [], total: 0, offset: 0, limit: 100, hasMore: false },
      // HAR-77: the contract refuses the extra fields before the proof looks.
      "(root) must NOT have additional properties 'total'; (root) must NOT have additional properties 'offset'",
    ],
    [
      'has a continuationToken',
      { readings: [], limit: 100, hasMore: false, continuationToken: 'x' },
      '"continuationToken":"x"',
    ],
    ['has more pages', { readings: [], limit: 100, hasMore: true }, '"hasMore":true'],
  ])(
    '(b) exits non-zero when GET /temperatures/history for a new device %s',
    async (_label, emptyHistoryBody, shown) => {
      const result = await runAgainstStub({ emptyHistoryBody });

      expect(result.exitCode).not.toBe(0);
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]).toContain('FAIL temperatures ›');
      expect(result.failures[0]).toContain('GET /temperatures/history → 200');
      expect(result.failures[0]).toContain(shown);
    }
  );

  it('(b) HAR-75: exits non-zero when GET /temperatures/history accepts offset=0', async () => {
    const result = await runAgainstStub({ historyAcceptsOffset: true });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(
      'FAIL temperatures › GET /temperatures/history with offset=0 is 400 VALIDATION_ERROR'
    );
    expect(result.failures[0]).toContain('GET /temperatures/history → 200: expected 400');
  });

  it('(a) HAR-75: the temperatures proof sends offset=0 and expects no RU on its 400', async () => {
    const result = await runAgainstStub({}, 'ok', [temperaturesGroup]);

    expect(result.failures).toEqual([]);
    expect(
      currentStub().requests.filter(r => /^\/api\/temperatures\/history\?.*&offset=0$/.test(r.path))
    ).toHaveLength(1);
    expect(result.lines.some(line => /^\s+GET\s+\/temperatures\/history\s+400\s/.test(line))).toBe(
      true
    );
  });

  it.each(TEMPERATURE_ROUTES)('(c) exits non-zero when %s omits the RU header', async route => {
    const result = await runAgainstStub({ omitChargeOn: route });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(temperatureGroups(route).length);
    temperatureGroups(route).forEach(group => {
      const failure = result.failures.find(line => line.startsWith(group));
      expect(failure).toContain(route);
      expect(failure).toContain(`missing ${REQUEST_CHARGE_HEADER} header`);
    });
  });

  it.each(USER_ROUTES)('(c) exits non-zero when %s omits the RU header', async route => {
    const result = await runAgainstStub({ omitChargeOn: route });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(route);
    expect(result.failures[0]).toContain(`missing ${REQUEST_CHARGE_HEADER} header`);
  });
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('temperatures: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(temperaturesGroup, 'temperatures', [
    ['POST /devices/claim', 1, 1],
    ['DELETE /devices/{id}', 1, 1],
  ]);
});
