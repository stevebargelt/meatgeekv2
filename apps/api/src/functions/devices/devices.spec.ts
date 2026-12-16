/**
 * HAR-20 (MG-80) — the devices handlers, with NO Azure and NO credentials.
 * HAR-85 adds DELETE /devices/{id}; HAR-136 makes it a release (its own cases
 * are in delete-device.spec.ts). Here DELETE runs with no cook lock and a hub
 * with no twin for the device, so the HAR-85 cases keep their meaning.
 *
 * Each handler runs over the REAL DevicesRepository on an in-memory container
 * that stamps Cosmos system properties on every document, so the
 * no-underscore-keys assertions test the actual mapping. Principals are real
 * base64 X-MS-CLIENT-PRINCIPAL headers read by the real principal.ts.
 */
import * as fs from 'fs';
import * as path from 'path';

import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';
import type { Device } from '@meatgeekv2/api-interfaces';

import { principalFromRequest } from '../../shared/auth/principal';
import { CosmosConfigError } from '../../shared/cosmos/cosmos-adapter';
import { CooksRepository } from '../../shared/cosmos/cooks-repository';
import { DevicesRepository } from '../../shared/cosmos/devices-repository';
import {
  COOKS_READ_CHARGE,
  FakeCooksContainer,
} from '../../shared/cosmos/fake-cooks-container.testing';
import {
  DELETE_CHARGE,
  FAKE_ACCOUNT_ENDPOINT,
  FakeDevicesContainer,
  QUERY_CHARGE,
  READ_CHARGE,
  WRITE_CHARGE,
} from '../../shared/cosmos/fake-devices-container.testing';
import {
  FakeTemperaturesContainer,
  TEMPERATURES_QUERY_CHARGE,
  routedDocument,
} from '../../shared/cosmos/fake-temperatures-container.testing';
import { TemperaturesRepository } from '../../shared/cosmos/temperatures-repository';
import { REQUEST_CHARGE_HEADER } from '../../shared/cosmos/request-charge';
import { DeviceTwinError } from '../../shared/iothub/device-twin';
import { FakeTwinHub } from '../../shared/iothub/fake-device-twin.testing';
import { deleteDeviceHandler, type DeleteDeviceDeps } from './delete-device';
import { DEVICE_UNIT_COPY_MAX_ROUNDS } from './device-unit-step';
import { defaultDevicesDeps, type GetDevicesDeps } from './devices-http';
import { getDeviceHandler } from './get-device';
import { getDevicesHandler } from './get-devices';
import { updateDeviceHandler } from './update-device';
import { storedCookRules } from '../cooks/active-cook/active-cook';

const TID = 'tid-bbbb-2222';
const OID = 'oid-aaaa-1111';
const OTHER_OID = 'oid-zzzz-9999';
const USER_ID = `${TID}:${OID}`;
/** #297: the server clock the GETs judge `liveness` at. */
const NOW = new Date('2026-12-03T12:00:00.000Z');
const OTHER_USER_ID = `${TID}:${OTHER_OID}`;

function encodedPrincipal(oid: string, tid = TID): string {
  const payload = {
    claims: [
      { typ: 'http://schemas.microsoft.com/identity/claims/objectidentifier', val: oid },
      { typ: 'http://schemas.microsoft.com/identity/claims/tenantid', val: tid },
    ],
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

interface RequestOptions {
  principal?: string | null;
  params?: Record<string, string>;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: unknown;
  rawBody?: string;
}

function request(options: RequestOptions = {}): HttpRequest {
  const headers = new Map<string, string>(
    Object.entries(options.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
  );
  const principal = options.principal === undefined ? encodedPrincipal(OID) : options.principal;
  if (principal !== null) {
    headers.set('x-ms-client-principal', principal);
  }
  const query = new Map(Object.entries(options.query ?? {}));
  return {
    json: async () => {
      if (options.rawBody !== undefined) {
        return JSON.parse(options.rawBody);
      }
      return options.body;
    },
    headers: { get: (k: string) => headers.get(k.toLowerCase()) ?? null },
    query: { get: (k: string) => query.get(k) ?? null },
    params: options.params ?? {},
  } as unknown as HttpRequest;
}

function context() {
  const logs: string[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const ctx = {
    invocationId: 'inv-7',
    log: (...args: unknown[]) => logs.push(args.map(String).join(' ')),
    warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
    error: (...args: unknown[]) => errors.push(args.map(String).join(' ')),
  } as unknown as InvocationContext;
  return { ctx, logs, errors, warnings };
}

function setup() {
  const fake = new FakeDevicesContainer();
  const getRepository = jest.fn(() => new DevicesRepository(fake.asContainer()));
  const cooks = new FakeCooksContainer();
  const twins = new FakeTwinHub();
  const temperatures = new FakeTemperaturesContainer();
  // DeleteDeviceDeps is the DevicesHandlerDeps every other route takes, plus
  // the cook lock and the twin hub DELETE uses; GetDevicesDeps adds the
  // Readings and the clock the GETs work out `liveness` from (#297).
  const deps: DeleteDeviceDeps & GetDevicesDeps = {
    resolvePrincipal: principalFromRequest,
    getRepository,
    getCooksRepository: () => new CooksRepository(cooks.asContainer(), storedCookRules),
    getDeviceTwin: () => twins,
    getTemperatures: () => new TemperaturesRepository(temperatures.asContainer()),
    now: () => NOW,
  };
  return { fake, deps, getRepository, cooks, twins, temperatures };
}

function device(overrides: Partial<Device> = {}): Device {
  return {
    id: 'smoker-1',
    userId: USER_ID,
    name: 'Backyard Smoker',
    model: 'MeatGeek V1',
    isActive: true,
    ...overrides,
  };
}

/** Every key, at any depth, that starts with `_`. */
function underscoreKeys(value: unknown, at = ''): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => underscoreKeys(item, `${at}[${i}]`));
  }
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, member]) => [
      ...(key.startsWith('_') ? [`${at}.${key}`] : []),
      ...underscoreKeys(member, `${at}.${key}`),
    ]);
  }
  return [];
}

function header(response: HttpResponseInit, name: string): string | undefined {
  return (response.headers as Record<string, string> | undefined)?.[name];
}

type Handler = (
  request: HttpRequest,
  context: InvocationContext,
  deps: DeleteDeviceDeps & GetDevicesDeps
) => Promise<HttpResponseInit>;

/** One valid, successful-path request per route, for the shared cases below. */
const ROUTES: Array<{ name: string; handler: Handler; request: () => RequestOptions }> = [
  { name: 'GET /devices', handler: getDevicesHandler, request: () => ({}) },
  {
    name: 'GET /devices/{id}',
    handler: getDeviceHandler,
    request: () => ({ params: { id: 'smoker-1' } }),
  },
  {
    name: 'PATCH /devices/{id}',
    handler: updateDeviceHandler,
    request: () => ({ params: { id: 'smoker-1' }, body: { location: 'Garage' } }),
  },
  {
    name: 'DELETE /devices/{id}',
    handler: deleteDeviceHandler,
    request: () => ({ params: { id: 'smoker-1' } }),
  },
];

describe('HAR-20 devices routes — shared contract', () => {
  describe.each(ROUTES)('$name', ({ handler, request: valid }) => {
    it('answers 401 without a principal and never reaches the repository', async () => {
      const { deps, getRepository } = setup();
      const { ctx } = context();

      const response = await handler(request({ ...valid(), principal: null }), ctx, deps);

      expect(response.status).toBe(401);
      expect(response.jsonBody).toMatchObject({
        error: 'UNAUTHENTICATED',
        reason: 'principal_header_missing',
      });
      expect(getRepository).not.toHaveBeenCalled();
      expect(header(response, REQUEST_CHARGE_HEADER)).toBeUndefined();
    });

    it('answers 401 for an unparseable principal', async () => {
      const { deps, getRepository } = setup();
      const { ctx } = context();

      const response = await handler(request({ ...valid(), principal: '%%%' }), ctx, deps);

      expect(response.status).toBe(401);
      expect(getRepository).not.toHaveBeenCalled();
    });

    it('answers a sanitized 500 when the devices container setting is missing (CosmosConfigError)', async () => {
      const { deps } = setup();
      deps.getRepository = () => {
        throw new CosmosConfigError('COSMOSDB_DEVICES_CONTAINER_NAME');
      };
      const { ctx, errors } = context();

      const response = await handler(request(valid()), ctx, deps);

      expect(response.status).toBe(500);
      expect(response.jsonBody).toEqual({
        error: 'INTERNAL_SERVER_ERROR',
        message: expect.stringMatching(/^Failed to /),
        requestId: 'inv-7',
      });
      expect(JSON.stringify(response.jsonBody)).not.toContain('COSMOSDB');
      expect(errors.join('\n')).toContain('cosmos_devices_container_not_configured');
    });

    it('answers a sanitized 500 on a Cosmos failure, leaking no endpoint or claim', async () => {
      const { fake, deps } = setup();
      fake.seed(device());
      for (const operation of ['read', 'query', 'create', 'replace', 'delete'] as const) {
        fake.failNext(operation, 503);
      }
      const { ctx, errors, logs } = context();

      const response = await handler(request(valid()), ctx, deps);

      expect(response.status).toBe(500);
      expect(response.jsonBody).toEqual({
        error: 'INTERNAL_SERVER_ERROR',
        message: expect.stringMatching(/^Failed to /),
        requestId: 'inv-7',
      });
      expect(header(response, REQUEST_CHARGE_HEADER)).toMatch(/^\d+(\.\d+)?$/);
      const everything = [JSON.stringify(response), ...errors, ...logs].join('\n');
      for (const secret of [FAKE_ACCOUNT_ENDPOINT, 'documents.azure.com', OID, TID]) {
        expect(everything).not.toContain(secret);
      }
      expect(errors.join('\n')).toContain('cosmos_status_503');
    });

    it('returns no key starting with `_` and carries the request-charge header', async () => {
      const { fake, deps } = setup();
      fake.seed(
        device({ configuration: { temperatureUnit: 'celsius' } as Device['configuration'] })
      );
      const { ctx } = context();

      const response = await handler(request(valid()), ctx, deps);

      expect(response.status).toBeLessThan(300);
      expect(underscoreKeys(response.jsonBody)).toEqual([]);
      expect(Number(header(response, REQUEST_CHARGE_HEADER))).toBeGreaterThan(0);
    });

    it('HAR-143: never answers with connectionStatus, even for a document stored with it', async () => {
      const { fake, deps } = setup();
      fake.seed({ ...device(), connectionStatus: 'online' } as Device);
      const { ctx } = context();

      const response = await handler(request(valid()), ctx, deps);

      expect(response.status).toBeLessThan(300);
      expect(JSON.stringify(response.jsonBody ?? null)).not.toContain('connectionStatus');
    });
  });
});

/** HAR-143: what a device whose twin could not be read reports. */
const UNKNOWN = { state: 'unknown', lastActivityAt: null } as const;

/** #297: no Reading and no answer from IoT Hub: "Status unknown". */
const NOT_KNOWN = { latestReadingAt: null } as const;

describe('GET /devices', () => {
  it('returns 200 { devices } for the caller only', async () => {
    const { fake, deps } = setup();
    fake.seed(device());
    fake.seed(device({ id: 'smoker-2', name: 'Patio' }));
    fake.seed(device({ id: 'theirs', userId: OTHER_USER_ID }));
    const { ctx } = context();

    const response = await getDevicesHandler(request(), ctx, deps);

    expect(response.status).toBe(200);
    expect(response.jsonBody).toEqual({
      devices: [
        { ...device(), connection: UNKNOWN, liveness: NOT_KNOWN },
        { ...device({ id: 'smoker-2', name: 'Patio' }), connection: UNKNOWN, liveness: NOT_KNOWN },
      ],
    });
    expect(header(response, REQUEST_CHARGE_HEADER)).toBe(
      String(QUERY_CHARGE + 2 * TEMPERATURES_QUERY_CHARGE)
    );
  });

  it('HAR-143: maps each twin to connected / disconnected and its lastActivityTime', async () => {
    const { fake, deps, twins } = setup();
    fake.seed(device({ id: 'smoker-1', name: 'A' }));
    fake.seed(device({ id: 'smoker-2', name: 'B' }));
    twins.addDevice('smoker-1').setConnection('smoker-1', {
      connectionState: 'Connected',
      lastActivityTime: '2026-11-20T12:34:56.1234567Z',
    });
    twins.addDevice('smoker-2').setConnection('smoker-2', {
      connectionState: 'Disconnected',
      lastActivityTime: '2026-11-19T08:00:00Z',
    });
    const { ctx } = context();

    const response = await getDevicesHandler(request(), ctx, deps);

    expect(response.status).toBe(200);
    const { devices } = response.jsonBody as { devices: Device[] };
    expect(devices.map(d => [d.id, d.connection])).toEqual([
      ['smoker-1', { state: 'connected', lastActivityAt: '2026-11-20T12:34:56.123Z' }],
      ['smoker-2', { state: 'disconnected', lastActivityAt: '2026-11-19T08:00:00.000Z' }],
    ]);
  });

  it('HAR-143: a device IoT Hub has never heard from (0001-01-01) has lastActivityAt null', async () => {
    const { fake, deps, twins } = setup();
    fake.seed(device());
    twins.addDevice('smoker-1').setConnection('smoker-1', {
      connectionState: 'Disconnected',
      lastActivityTime: '0001-01-01T00:00:00Z',
    });

    const response = await getDevicesHandler(request(), context().ctx, deps);

    const { devices } = response.jsonBody as { devices: Device[] };
    expect(devices[0].connection).toEqual({ state: 'disconnected', lastActivityAt: null });
  });

  it('HAR-143: a device that only synced its twin is heard from at its last reported-properties write', async () => {
    const { fake, deps, twins } = setup();
    fake.seed(device());
    twins
      .addDevice(
        'smoker-1',
        {},
        { claimGeneration: '0', $metadata: { $lastUpdated: '2026-11-23T09:28:49.5Z' } }
      )
      .setConnection('smoker-1', {
        connectionState: 'Disconnected',
        lastActivityTime: '0001-01-01T00:00:00Z',
      });

    const response = await getDevicesHandler(request(), context().ctx, deps);

    const { devices } = response.jsonBody as { devices: Device[] };
    expect(devices[0].connection).toEqual({
      state: 'disconnected',
      lastActivityAt: '2026-11-23T09:28:49.500Z',
    });
  });

  it('HAR-143: a twin 404 or a twin failure makes that device unknown, and the list still answers 200', async () => {
    const { fake, deps, twins } = setup();
    fake.seed(device({ id: 'smoker-1', name: 'A' })); // no twin: 404
    fake.seed(device({ id: 'smoker-2', name: 'B' })); // the read fails
    fake.seed(device({ id: 'smoker-3', name: 'C' })); // the read times out (no status)
    fake.seed(device({ id: 'smoker-4', name: 'D' }));
    twins.addDevice('smoker-2');
    twins.addDevice('smoker-3');
    twins.addDevice('smoker-4').setConnection('smoker-4', {
      connectionState: 'Connected',
      lastActivityTime: '2026-11-20T12:00:00Z',
    });
    const getTwin = twins.getTwin.bind(twins);
    jest.spyOn(twins, 'getTwin').mockImplementation(async id => {
      if (id === 'smoker-2') throw new DeviceTwinError('get_twin', 500);
      if (id === 'smoker-3') throw new DeviceTwinError('get_twin');
      return getTwin(id);
    });
    const { ctx, logs, errors, warnings } = context();

    const response = await getDevicesHandler(request(), ctx, deps);

    expect(response.status).toBe(200);
    const { devices } = response.jsonBody as { devices: Device[] };
    expect(devices.map(d => [d.id, d.connection])).toEqual([
      ['smoker-1', UNKNOWN],
      ['smoker-2', UNKNOWN],
      ['smoker-3', UNKNOWN],
      ['smoker-4', { state: 'connected', lastActivityAt: '2026-11-20T12:00:00.000Z' }],
    ]);
    expect(header(response, REQUEST_CHARGE_HEADER)).toBe(
      String(QUERY_CHARGE + 4 * TEMPERATURES_QUERY_CHARGE)
    );
    // The summary line is counts only: no device id reaches it.
    const logged = [...logs, ...errors].join('\n');
    expect(logged).toContain(
      'getDevices connections connected=1 disconnected=0 unknown=0 no_twin=1 failed=2'
    );
    for (const id of ['smoker-1', 'smoker-2', 'smoker-3', 'smoker-4']) {
      expect(logged).not.toContain(id);
    }
    // #806: each failed read is one warning with its device id and code. No
    // twin (404) is not a failure.
    expect(warnings).toEqual([
      'getDevices connection lookup failed device=smoker-2 code=iothub_get_twin_status_500',
      'getDevices connection lookup failed device=smoker-3 code=iothub_get_twin_failed',
    ]);
  });

  describe('#806: a hung twin read', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('does not hold the list past 3 s: that device has no connection or liveness state, the other is unaffected', async () => {
      const { fake, deps, twins } = setup();
      fake.seed(device({ id: 'smoker-1', name: 'A' })); // its read never settles
      fake.seed(device({ id: 'smoker-2', name: 'B' }));
      twins.addDevice('smoker-1');
      twins.addDevice('smoker-2').setConnection('smoker-2', {
        connectionState: 'Connected',
        lastActivityTime: '2026-11-20T12:00:00Z',
      });
      const getTwin = twins.getTwin.bind(twins);
      jest
        .spyOn(twins, 'getTwin')
        .mockImplementation(id => (id === 'smoker-1' ? new Promise(() => undefined) : getTwin(id)));
      const { ctx, warnings } = context();

      let answered: HttpResponseInit | undefined;
      const pending = getDevicesHandler(request(), ctx, deps).then(r => (answered = r));
      await jest.advanceTimersByTimeAsync(2_999);
      expect(answered).toBeUndefined();
      await jest.advanceTimersByTimeAsync(1);
      await pending;

      expect(answered?.status).toBe(200);
      // NOT_KNOWN has no `state`: "Status unknown".
      expect(answered?.jsonBody).toEqual({
        devices: [
          expect.objectContaining({ id: 'smoker-1', connection: UNKNOWN, liveness: NOT_KNOWN }),
          expect.objectContaining({
            id: 'smoker-2',
            connection: { state: 'connected', lastActivityAt: '2026-11-20T12:00:00.000Z' },
            liveness: { state: 'online', latestReadingAt: null },
          }),
        ],
      });
      expect(warnings).toEqual([
        'getDevices connection lookup failed device=smoker-1 code=timeout',
      ]);
    });
  });

  it('HAR-143: an unconfigured hub makes every device unknown, and the list still answers 200', async () => {
    const { fake, deps } = setup();
    fake.seed(device());
    deps.getDeviceTwin = () => {
      throw new DeviceTwinError('configuration');
    };

    const response = await getDevicesHandler(request(), context().ctx, deps);

    expect(response.status).toBe(200);
    expect(response.jsonBody).toEqual({
      devices: [{ ...device(), connection: UNKNOWN, liveness: NOT_KNOWN }],
    });
  });

  it('HAR-143: never returns connectionStatus, even from a document stored with it', async () => {
    const { fake, deps } = setup();
    fake.seed({ ...device(), connectionStatus: 'unknown' } as Device);

    const response = await getDevicesHandler(request(), context().ctx, deps);

    const { devices } = response.jsonBody as { devices: Device[] };
    expect(devices).toHaveLength(1);
    expect(devices[0]).not.toHaveProperty('connectionStatus');
    expect(JSON.stringify(response.jsonBody)).not.toContain('connectionStatus');
  });

  it('#297: each device carries liveness: Live from a recent Reading, else Online or Offline', async () => {
    const { fake, deps, twins, temperatures } = setup();
    fake.seed(device({ id: 'smoker-1', name: 'A' }));
    fake.seed(device({ id: 'smoker-2', name: 'B' }));
    fake.seed(device({ id: 'smoker-3', name: 'C' }));
    twins.addDevice('smoker-1').setConnection('smoker-1', { connectionState: 'Disconnected' });
    twins.addDevice('smoker-2').setConnection('smoker-2', { connectionState: 'Connected' });
    twins.addDevice('smoker-3').setConnection('smoker-3', { connectionState: 'Disconnected' });
    // 90 s old at the default 30 s interval: still Live. 91 s old: not.
    const live = new Date(NOW.getTime() - 90_000).toISOString();
    const old = new Date(NOW.getTime() - 91_000).toISOString();
    temperatures.seed(routedDocument({ deviceId: 'smoker-1', enqueuedTime: live }));
    temperatures.seed(routedDocument({ deviceId: 'smoker-2', enqueuedTime: old }));
    const { ctx, logs } = context();

    const response = await getDevicesHandler(request(), ctx, deps);

    expect(response.status).toBe(200);
    expect(response.jsonBody).toHaveProperty(['devices', 0, 'liveness'], {
      state: 'live',
      latestReadingAt: live,
    });
    expect(response.jsonBody).toHaveProperty(['devices', 1, 'liveness'], {
      state: 'online',
      latestReadingAt: old,
    });
    expect(response.jsonBody).toHaveProperty(['devices', 2, 'liveness'], {
      state: 'offline',
      latestReadingAt: null,
    });
    expect(logs.join('\n')).toContain('getDevices liveness live=1 online=1 offline=1 unknown=0');
  });

  it('#297: a Readings read that fails makes that device unknown and still answers 200', async () => {
    const { fake, deps, twins, temperatures } = setup();
    fake.seed(device());
    twins.addDevice('smoker-1').setConnection('smoker-1', { connectionState: 'Connected' });
    temperatures.failNext(503);
    const { ctx, errors } = context();

    const response = await getDevicesHandler(request(), ctx, deps);

    expect(response.status).toBe(200);
    expect(response.jsonBody).toHaveProperty(['devices', 0, 'liveness'], NOT_KNOWN);
    expect(header(response, REQUEST_CHARGE_HEADER)).toBe(
      String(QUERY_CHARGE + TEMPERATURES_QUERY_CHARGE)
    );
    expect(errors).toEqual([]);
  });

  it('takes identity only from the principal: ?userId= and x-user-id for another user are ignored', async () => {
    const { fake, deps } = setup();
    fake.seed(device());
    fake.seed(device({ id: 'theirs', userId: OTHER_USER_ID, name: 'Theirs' }));
    const { ctx, logs } = context();

    const response = await getDevicesHandler(
      request({ query: { userId: OTHER_USER_ID }, headers: { 'x-user-id': OTHER_USER_ID } }),
      ctx,
      deps
    );

    expect(response.status).toBe(200);
    const { devices } = response.jsonBody as { devices: Device[] };
    expect(devices.map(d => d.id)).toEqual(['smoker-1']);
    expect(fake.calls[0].parameters).toEqual([{ name: '@userId', value: USER_ID }]);
    expect(logs.join('\n')).not.toContain(OID);
  });

  it('returns an empty list for a caller with no devices', async () => {
    const { deps } = setup();
    const { ctx } = context();
    const response = await getDevicesHandler(request(), ctx, deps);
    expect(response.jsonBody).toEqual({ devices: [] });
  });
});

describe('GET /devices/{id}', () => {
  it('returns 200 with the Device the caller owns', async () => {
    const { fake, deps } = setup();
    fake.seed(device());
    const { ctx } = context();

    const response = await getDeviceHandler(request({ params: { id: 'smoker-1' } }), ctx, deps);

    expect(response.status).toBe(200);
    expect(response.jsonBody).toEqual({ ...device(), connection: UNKNOWN, liveness: NOT_KNOWN });
    expect(header(response, REQUEST_CHARGE_HEADER)).toBe(
      String(READ_CHARGE + TEMPERATURES_QUERY_CHARGE)
    );
  });

  it('HAR-143: carries the connection read from the device twin', async () => {
    const { fake, deps, twins } = setup();
    fake.seed(device());
    twins.addDevice('smoker-1').setConnection('smoker-1', {
      connectionState: 'Connected',
      lastActivityTime: '2026-11-20T12:00:00Z',
    });

    const response = await getDeviceHandler(
      request({ params: { id: 'smoker-1' } }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(200);
    expect((response.jsonBody as Device).connection).toEqual({
      state: 'connected',
      lastActivityAt: '2026-11-20T12:00:00.000Z',
    });
    expect(twins.gets).toEqual(['smoker-1']);
  });

  it('#297: carries liveness from the Readings since the caller claimed it', async () => {
    const { fake, deps, twins, temperatures } = setup();
    const claimedAt = new Date(NOW.getTime() - 10_000).toISOString();
    fake.seed(device({ claimedAt }));
    twins.addDevice('smoker-1').setConnection('smoker-1', { connectionState: 'Connected' });
    // A Reading from before the claim is not the caller's.
    temperatures.seed(
      routedDocument({
        deviceId: 'smoker-1',
        enqueuedTime: new Date(NOW.getTime() - 11_000).toISOString(),
      })
    );

    const { ctx, logs } = context();

    const response = await getDeviceHandler(request({ params: { id: 'smoker-1' } }), ctx, deps);

    expect(response.jsonBody).toHaveProperty('liveness', {
      state: 'online',
      latestReadingAt: null,
    });
    // Counts only: no device id reaches the log.
    expect(logs.join('\n')).toContain('getDevice liveness live=0 online=1 offline=0 unknown=0');
    expect(logs.join('\n')).not.toContain('smoker-1');
  });

  it('HAR-143: a twin failure makes the device unknown and still answers 200', async () => {
    const { fake, deps, twins } = setup();
    fake.seed({ ...device(), connectionStatus: 'online' } as Device);
    twins.addDevice('smoker-1');
    twins.failNext('get_twin', 503);
    const { ctx, logs, warnings } = context();

    const response = await getDeviceHandler(request({ params: { id: 'smoker-1' } }), ctx, deps);

    expect(response.status).toBe(200);
    expect(response.jsonBody).toEqual({ ...device(), connection: UNKNOWN, liveness: NOT_KNOWN });
    expect(JSON.stringify(response.jsonBody)).not.toContain('connectionStatus');
    expect(logs.join('\n')).toContain('getDevice connection');
    expect(logs.join('\n')).toContain('getDevice liveness live=0 online=0 offline=0 unknown=1');
    expect(logs.join('\n')).not.toContain('smoker-1');
    // #806: the failed read is one warning naming the device and its code.
    expect(warnings).toEqual([
      'getDevice connection lookup failed device=smoker-1 code=iothub_get_twin_status_503',
    ]);
  });

  describe('#806: a hung twin read', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('answers at 3 s with the device unknown and logs code=timeout', async () => {
      const { fake, deps, twins } = setup();
      fake.seed(device());
      twins.addDevice('smoker-1');
      jest.spyOn(twins, 'getTwin').mockImplementation(() => new Promise(() => undefined));
      const { ctx, warnings } = context();

      let answered: HttpResponseInit | undefined;
      const pending = getDeviceHandler(request({ params: { id: 'smoker-1' } }), ctx, deps).then(
        r => (answered = r)
      );
      await jest.advanceTimersByTimeAsync(2_999);
      expect(answered).toBeUndefined();
      await jest.advanceTimersByTimeAsync(1);
      await pending;

      expect(answered?.status).toBe(200);
      expect(answered?.jsonBody).toEqual({ ...device(), connection: UNKNOWN, liveness: NOT_KNOWN });
      expect(warnings).toEqual(['getDevice connection lookup failed device=smoker-1 code=timeout']);
    });
  });

  it('HAR-143: reads no twin for a device the caller does not own', async () => {
    const { fake, deps, twins } = setup();
    fake.seed(device({ id: 'theirs', userId: OTHER_USER_ID }));
    twins.addDevice('theirs');

    const response = await getDeviceHandler(
      request({ params: { id: 'theirs' } }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(404);
    expect(twins.gets).toEqual([]);
  });

  it('answers 404 for a foreign device, identical to an unknown one', async () => {
    const { fake, deps } = setup();
    fake.seed(device({ id: 'theirs', userId: OTHER_USER_ID }));

    const foreign = await getDeviceHandler(
      request({ params: { id: 'theirs' } }),
      context().ctx,
      deps
    );
    const unknown = await getDeviceHandler(
      request({ params: { id: 'nobody' } }),
      context().ctx,
      deps
    );

    expect(foreign.status).toBe(404);
    expect(foreign.jsonBody).toEqual(unknown.jsonBody);
    expect(foreign.jsonBody).toEqual({
      error: 'NOT_FOUND',
      message: 'Device not found',
      requestId: 'inv-7',
    });
    expect(header(foreign, REQUEST_CHARGE_HEADER)).toBe(String(READ_CHARGE));
  });

  it('answers 404 for another user’s device even with ?userId= / x-user-id naming that user', async () => {
    const { fake, deps } = setup();
    fake.seed(device({ id: 'theirs', userId: OTHER_USER_ID }));

    const response = await getDeviceHandler(
      request({
        params: { id: 'theirs' },
        query: { userId: OTHER_USER_ID },
        headers: { 'x-user-id': OTHER_USER_ID },
      }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(404);
  });
});

describe('PATCH /devices/{id}', () => {
  it('merges configuration over the stored one and returns 200 with the Device', async () => {
    const { fake, deps } = setup();
    fake.seed(
      device({
        configuration: {
          temperatureUnit: 'celsius',
          pollingInterval: 30,
        },
      })
    );
    const { ctx } = context();

    const response = await updateDeviceHandler(
      request({
        params: { id: 'smoker-1' },
        body: {
          name: 'Renamed',
          location: 'Garage',
          configuration: { pollingInterval: 10 },
        },
      }),
      ctx,
      deps
    );

    expect(response.status).toBe(200);
    expect(response.jsonBody).toEqual(
      device({
        name: 'Renamed',
        location: 'Garage',
        configuration: {
          temperatureUnit: 'celsius',
          pollingInterval: 10,
        },
      })
    );
    expect(fake.calls.find(c => c.operation === 'replace')?.ifMatch).toMatch(/^"etag-/);
  });

  it('answers 404 for a foreign device and leaves it untouched', async () => {
    const { fake, deps } = setup();
    fake.seed(device({ id: 'theirs', userId: OTHER_USER_ID, location: 'Theirs' }));

    const response = await updateDeviceHandler(
      request({ params: { id: 'theirs' }, body: { location: 'Mine now' } }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(404);
    expect(response.jsonBody).toMatchObject({ error: 'NOT_FOUND', message: 'Device not found' });
    expect(fake.stored('theirs')?.['location']).toBe('Theirs');
    expect(fake.calls.map(c => c.operation)).toEqual(['read']);
  });

  it('answers 404 for an unknown device', async () => {
    const { deps } = setup();
    const response = await updateDeviceHandler(
      request({ params: { id: 'nobody' }, body: { location: 'x' } }),
      context().ctx,
      deps
    );
    expect(response.status).toBe(404);
  });

  it('answers 409 CONCURRENT_UPDATE when the ETag no longer matches', async () => {
    const { fake, deps } = setup();
    fake.seed(device());
    fake.beforeReplace = id => fake.touch(id);

    const response = await updateDeviceHandler(
      request({ params: { id: 'smoker-1' }, body: { location: 'Late' } }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(409);
    expect(response.jsonBody).toMatchObject({ error: 'CONCURRENT_UPDATE' });
    expect(header(response, REQUEST_CHARGE_HEADER)).toBe(String(READ_CHARGE + WRITE_CHARGE));
  });

  it('answers 409 DEVICE_CONFLICT when renaming onto another of the caller’s devices', async () => {
    const { fake, deps } = setup();
    fake.seed(device());
    fake.seed(device({ id: 'smoker-2', name: 'Patio' }));

    const response = await updateDeviceHandler(
      request({ params: { id: 'smoker-1' }, body: { name: 'Patio' } }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(409);
    expect(response.jsonBody).toMatchObject({ error: 'DEVICE_CONFLICT' });
  });

  it.each([
    ['an empty body', {}],
    ['a userId', { userId: OTHER_USER_ID }],
    ['isActive', { isActive: false }],
    ['a blank name', { name: ' ' }],
    ['a configuration array', { configuration: [] }],
    ['a pollingInterval of 0', { configuration: { pollingInterval: 0 } }],
  ])('answers 400 VALIDATION_ERROR for %s, with no Cosmos call', async (_case, body) => {
    const { fake, deps } = setup();
    fake.seed(device());

    const response = await updateDeviceHandler(
      request({ params: { id: 'smoker-1' }, body }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(400);
    expect(response.jsonBody).toMatchObject({ error: 'VALIDATION_ERROR' });
    expect(fake.calls).toEqual([]);
  });
});

describe('#1009: PATCH /devices/{id} copies the Device unit into the twin', () => {
  it('a change to celsius sets desired.temperatureUnit, leaving the cook properties alone', async () => {
    const { fake, deps, twins } = setup();
    fake.seed(device());
    twins.addDevice('smoker-1', { activeCookId: 'cook-1', temperatureUnit: 'fahrenheit' });
    const { ctx, logs } = context();

    const response = await updateDeviceHandler(
      request({
        params: { id: 'smoker-1' },
        body: { configuration: { temperatureUnit: 'celsius' } },
      }),
      ctx,
      deps
    );

    expect(response.status).toBe(200);
    expect(twins.desired('smoker-1')).toEqual({
      activeCookId: 'cook-1',
      temperatureUnit: 'celsius',
    });
    expect(logs).toContain('deviceUnitTwin patched (celsius)');
  });

  it('a Device with no configuration sends the fahrenheit default', async () => {
    const { fake, deps, twins } = setup();
    fake.seed(device());
    twins.addDevice('smoker-1');

    const response = await updateDeviceHandler(
      request({ params: { id: 'smoker-1' }, body: { location: 'Patio' } }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(200);
    expect(twins.desired('smoker-1')).toEqual({ temperatureUnit: 'fahrenheit' });
  });

  it('sends no PATCH when the twin already has the unit', async () => {
    const { fake, deps, twins } = setup();
    fake.seed(device({ configuration: { temperatureUnit: 'celsius', pollingInterval: 30 } }));
    twins.addDevice('smoker-1', { temperatureUnit: 'celsius' });
    const { ctx, logs } = context();

    await updateDeviceHandler(
      request({ params: { id: 'smoker-1' }, body: { location: 'Patio' } }),
      ctx,
      deps
    );

    expect(twins.patches).toEqual([]);
    expect(logs).toContain('deviceUnitTwin unchanged (celsius)');
  });

  it('a Device with no twin still answers 200', async () => {
    const { fake, deps } = setup();
    fake.seed(device());
    const { ctx, logs } = context();

    const response = await updateDeviceHandler(
      request({ params: { id: 'smoker-1' }, body: { location: 'Patio' } }),
      ctx,
      deps
    );

    expect(response.status).toBe(200);
    expect(logs).toContain('deviceUnitTwin noTwin (fahrenheit)');
  });

  it.each([
    [
      'a failed twin read',
      (twins: FakeTwinHub) => twins.failNext('get_twin', 503),
      'iothub_get_twin_status_503',
    ],
    [
      'a failed twin write',
      (twins: FakeTwinHub) => twins.failNext('patch_twin'),
      'iothub_patch_twin_failed',
    ],
  ])(
    '%s still answers 200 with the stored Device and warns with its fixed code',
    async (_case, fail, code) => {
      const { fake, deps, twins } = setup();
      fake.seed(device());
      twins.addDevice('smoker-1');
      fail(twins);
      const { ctx, warnings } = context();

      const response = await updateDeviceHandler(
        request({
          params: { id: 'smoker-1' },
          body: { configuration: { temperatureUnit: 'celsius' } },
        }),
        ctx,
        deps
      );

      expect(response.status).toBe(200);
      expect(fake.stored('smoker-1')?.['configuration']).toMatchObject({
        temperatureUnit: 'celsius',
      });
      expect(warnings).toEqual([`deviceUnitTwin failed: ${code}`]);
    }
  );

  it('a missing hub setting still answers 200', async () => {
    const { fake, deps } = setup();
    fake.seed(device());
    deps.getDeviceTwin = () => {
      throw new DeviceTwinError('configuration');
    };
    const { ctx, warnings } = context();

    const response = await updateDeviceHandler(
      request({ params: { id: 'smoker-1' }, body: { location: 'Patio' } }),
      ctx,
      deps
    );

    expect(response.status).toBe(200);
    expect(warnings).toEqual(['deviceUnitTwin failed: iothub_configuration_failed']);
  });

  it('no twin call on 404, 409 or 400', async () => {
    const { fake, deps, twins } = setup();
    fake.seed(device());
    fake.seed(device({ id: 'smoker-2', name: 'Patio' }));

    await updateDeviceHandler(
      request({ params: { id: 'nobody' }, body: { location: 'x' } }),
      context().ctx,
      deps
    );
    await updateDeviceHandler(
      request({ params: { id: 'smoker-1' }, body: { name: 'Patio' } }),
      context().ctx,
      deps
    );
    await updateDeviceHandler(
      request({ params: { id: 'smoker-1' }, body: {} }),
      context().ctx,
      deps
    );

    expect(twins.gets).toEqual([]);
  });

  const toCelsius = () =>
    request({
      params: { id: 'smoker-1' },
      body: { configuration: { temperatureUnit: 'celsius' } },
    });

  it('a newer PATCH stored before this one reaches the twin: the twin ends with the stored unit', async () => {
    const { fake, deps, twins } = setup();
    fake.seed(device());
    twins.addDevice('smoker-1');
    // Another PATCH stores fahrenheit after this one stored celsius, and its
    // own twin copy ran before this one's.
    twins.beforePatch = () =>
      fake.seed(device({ configuration: { temperatureUnit: 'fahrenheit', pollingInterval: 30 } }));
    const { ctx, logs, warnings } = context();

    const response = await updateDeviceHandler(toCelsius(), ctx, deps);

    expect(response.status).toBe(200);
    expect(twins.patches.map(patch => patch.desired)).toEqual([
      { temperatureUnit: 'celsius' },
      { temperatureUnit: 'fahrenheit' },
    ]);
    expect(twins.desired('smoker-1')).toEqual({ temperatureUnit: 'fahrenheit' });
    expect(logs.filter(line => line.startsWith('deviceUnitTwin'))).toEqual([
      'deviceUnitTwin patched (celsius)',
      'deviceUnitTwin patched (fahrenheit)',
    ]);
    expect(warnings).toEqual([]);
  });

  it(`gives up with a fixed code after ${DEVICE_UNIT_COPY_MAX_ROUNDS} rounds that each lose to a newer change`, async () => {
    const { fake, deps, twins } = setup();
    fake.seed(device());
    twins.addDevice('smoker-1');
    const flip = (written: unknown) =>
      fake.seed(
        device({
          configuration: {
            temperatureUnit: written === 'celsius' ? 'fahrenheit' : 'celsius',
            pollingInterval: 30,
          },
        })
      );
    const rearm = (): void => {
      twins.beforePatch = (_id, desired) => {
        flip(desired['temperatureUnit']);
        rearm();
      };
    };
    rearm();
    const { ctx, warnings } = context();

    const response = await updateDeviceHandler(toCelsius(), ctx, deps);

    expect(response.status).toBe(200);
    expect(twins.patches).toHaveLength(DEVICE_UNIT_COPY_MAX_ROUNDS);
    expect(DEVICE_UNIT_COPY_MAX_ROUNDS).toBe(3);
    expect(warnings).toEqual(['deviceUnitTwin failed: device_unit_twin_contended']);
  });

  it('a failed read-back still answers 200 and warns with a fixed code', async () => {
    const { fake, deps, twins } = setup();
    fake.seed(device());
    twins.addDevice('smoker-1');
    twins.beforePatch = () => fake.failNext('read');
    const { ctx, warnings } = context();

    const response = await updateDeviceHandler(toCelsius(), ctx, deps);

    expect(response.status).toBe(200);
    expect(twins.desired('smoker-1')).toEqual({ temperatureUnit: 'celsius' });
    expect(warnings).toEqual(['deviceUnitTwin failed: cosmos_device_read_failed']);
  });

  it('a Device deleted after its twin write stops the copy without a warning', async () => {
    const { fake, deps, twins } = setup();
    fake.seed(device());
    twins.addDevice('smoker-1');
    twins.beforePatch = () => fake.remove('smoker-1');
    const { ctx, warnings } = context();

    const response = await updateDeviceHandler(toCelsius(), ctx, deps);

    expect(response.status).toBe(200);
    expect(twins.patches).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it('a Device with no twin is not read back', async () => {
    const { fake, deps } = setup();
    fake.seed(device());

    await updateDeviceHandler(toCelsius(), context().ctx, deps);

    expect(fake.calls.filter(call => call.operation === 'read')).toHaveLength(1);
  });

  it('a retry of a PATCH whose twin write failed puts the unit in the twin', async () => {
    const { fake, deps, twins } = setup();
    fake.seed(device());
    twins.addDevice('smoker-1');
    twins.failNext('patch_twin', 503);

    expect((await updateDeviceHandler(toCelsius(), context().ctx, deps)).status).toBe(200);
    expect(twins.desired('smoker-1')).toEqual({});

    expect((await updateDeviceHandler(toCelsius(), context().ctx, deps)).status).toBe(200);
    expect(twins.desired('smoker-1')).toEqual({ temperatureUnit: 'celsius' });
  });
});

describe('DELETE /devices/{id} (HAR-85)', () => {
  it('answers 204 with no body, deletes the device, and carries every read and the delete RU', async () => {
    const { fake, deps } = setup();
    fake.seed(device());
    const { ctx, logs } = context();

    const response = await deleteDeviceHandler(request({ params: { id: 'smoker-1' } }), ctx, deps);

    expect(response.status).toBe(204);
    expect(response.jsonBody).toBeUndefined();
    expect(response.body).toBeUndefined();
    expect(header(response, 'X-Request-ID')).toBe('inv-7');
    // HAR-136: the ownership read, the cook-lock read, then the delete's own
    // read and the delete.
    expect(header(response, REQUEST_CHARGE_HEADER)).toBe(
      String(READ_CHARGE + COOKS_READ_CHARGE + READ_CHARGE + DELETE_CHARGE)
    );
    expect(fake.stored('smoker-1')).toBeUndefined();
    expect(logs.join('\n')).toContain('deleteDevice deleted');
  });

  it('answers 403 DEVICE_NOT_OWNED for another user’s device and leaves it', async () => {
    const { fake, deps } = setup();
    fake.seed(device({ id: 'theirs', userId: OTHER_USER_ID }));

    const response = await deleteDeviceHandler(
      request({ params: { id: 'theirs' } }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(403);
    expect(response.jsonBody).toEqual({
      error: 'DEVICE_NOT_OWNED',
      message: 'The device is not registered to the caller.',
      requestId: 'inv-7',
    });
    expect(header(response, REQUEST_CHARGE_HEADER)).toBe(String(READ_CHARGE));
    expect(fake.stored('theirs')).toBeDefined();
    expect(fake.calls.map(c => c.operation)).toEqual(['read']);
  });

  it('answers 403 even when ?userId= / x-user-id name the owner', async () => {
    const { fake, deps } = setup();
    fake.seed(device({ id: 'theirs', userId: OTHER_USER_ID }));

    const response = await deleteDeviceHandler(
      request({
        params: { id: 'theirs' },
        query: { userId: OTHER_USER_ID },
        headers: { 'x-user-id': OTHER_USER_ID },
      }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(403);
    expect(fake.stored('theirs')).toBeDefined();
  });

  it('answers 404 DEVICE_NOT_FOUND when no device has the id, with the read RU', async () => {
    const { deps } = setup();

    const response = await deleteDeviceHandler(
      request({ params: { id: 'nobody' } }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(404);
    expect(response.jsonBody).toEqual({
      error: 'DEVICE_NOT_FOUND',
      message: 'Device not found',
      requestId: 'inv-7',
    });
    expect(header(response, REQUEST_CHARGE_HEADER)).toBe(String(READ_CHARGE));
  });

  it('answers 404 DEVICE_NOT_FOUND for a second delete of the same device', async () => {
    const { fake, deps } = setup();
    fake.seed(device());

    const first = await deleteDeviceHandler(
      request({ params: { id: 'smoker-1' } }),
      context().ctx,
      deps
    );
    const second = await deleteDeviceHandler(
      request({ params: { id: 'smoker-1' } }),
      context().ctx,
      deps
    );

    expect([first.status, second.status]).toEqual([204, 404]);
    expect(second.jsonBody).toMatchObject({ error: 'DEVICE_NOT_FOUND' });
  });

  it('answers 401 without a principal: no Cosmos call, no RU header, nothing deleted', async () => {
    const { fake, deps, getRepository } = setup();
    fake.seed(device());

    const response = await deleteDeviceHandler(
      request({ params: { id: 'smoker-1' }, principal: null }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(401);
    expect(response.jsonBody).toMatchObject({ error: 'UNAUTHENTICATED' });
    expect(getRepository).not.toHaveBeenCalled();
    expect(header(response, REQUEST_CHARGE_HEADER)).toBeUndefined();
    expect(fake.stored('smoker-1')).toBeDefined();
  });

  it('answers a sanitized 500 carrying every read’s RU plus the failed delete’s', async () => {
    const { fake, deps } = setup();
    fake.seed(device());
    fake.failNext('delete', 503);
    const { ctx, errors } = context();

    const response = await deleteDeviceHandler(request({ params: { id: 'smoker-1' } }), ctx, deps);

    expect(response.status).toBe(500);
    expect(response.jsonBody).toEqual({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to delete device',
      requestId: 'inv-7',
    });
    expect(header(response, REQUEST_CHARGE_HEADER)).toBe(
      String(READ_CHARGE + COOKS_READ_CHARGE + READ_CHARGE + DELETE_CHARGE)
    );
    expect(errors.join('\n')).toContain('deleteDevice failed: cosmos_status_503');
    expect(errors.join('\n')).not.toContain(FAKE_ACCOUNT_ENDPOINT);
  });
});

describe('source guards', () => {
  const DIR = __dirname;
  const sources = fs
    .readdirSync(DIR)
    .filter(file => file.endsWith('.ts') && !file.endsWith('.spec.ts'))
    .map(file => fs.readFileSync(path.join(DIR, file), 'utf8'));

  it('reads no identity from the query string or an x-user-id header', () => {
    for (const source of sources) {
      expect(source).not.toMatch(/query\.get\(\s*['"]userId['"]/);
      expect(source).not.toMatch(/headers\.get\(\s*['"]x-user-id/i);
    }
  });

  it('uses the Device contract from @meatgeekv2/api-interfaces with no local re-declaration', () => {
    for (const source of sources) {
      expect(source).not.toMatch(/\binterface\s+Device\b/);
    }
  });
});
