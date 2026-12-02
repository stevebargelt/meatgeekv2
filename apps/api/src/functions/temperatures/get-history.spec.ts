/**
 * HAR-35 (MG-79 part 2) — GET /temperatures/history, with NO Azure and NO
 * credentials.
 *
 * The handler runs over the REAL DevicesRepository and TemperaturesRepository on
 * in-memory containers that stamp Cosmos system properties, and reads real
 * base64 X-MS-CLIENT-PRINCIPAL headers through the real principal.ts.
 *
 * HAR-75: paged by continuation token. `offset` is refused, there is no
 * `total`, and no COUNT query is ever issued.
 */
import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';
import type { Device, TemperatureHistoryResponse } from '@meatgeekv2/api-interfaces';

import { principalFromRequest } from '../../shared/auth/principal';
import { CooksRepository } from '../../shared/cosmos/cooks-repository';
import { DevicesRepository } from '../../shared/cosmos/devices-repository';
import {
  COOKS_READ_CHARGE,
  FakeCooksContainer,
} from '../../shared/cosmos/fake-cooks-container.testing';
import {
  FAKE_ACCOUNT_ENDPOINT,
  FakeDevicesContainer,
  READ_CHARGE,
} from '../../shared/cosmos/fake-devices-container.testing';
import {
  FakeTemperaturesContainer,
  TEMPERATURES_QUERY_CHARGE,
  routedDocument,
} from '../../shared/cosmos/fake-temperatures-container.testing';
import { REQUEST_CHARGE_HEADER } from '../../shared/cosmos/request-charge';
import { TemperaturesRepository } from '../../shared/cosmos/temperatures-repository';
import {
  getTemperatureHistoryHandler,
  withinCookWindow,
  type TemperatureHistoryHandlerDeps,
} from './get-history';
import { storedCookRules } from '../cooks/active-cook/active-cook';

const TID = 'tid-bbbb-2222';
const OID = 'oid-aaaa-1111';
const USER_ID = `${TID}:${OID}`;
const OTHER_USER_ID = `${TID}:oid-zzzz-9999`;
const DEVICE = 'smoker-1';

function encodedPrincipal(oid: string, tid = TID): string {
  const payload = {
    claims: [
      { typ: 'http://schemas.microsoft.com/identity/claims/objectidentifier', val: oid },
      { typ: 'http://schemas.microsoft.com/identity/claims/tenantid', val: tid },
    ],
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function request(
  query: Record<string, string>,
  principal: string | null = encodedPrincipal(OID),
  requestId?: string
): HttpRequest {
  const headers = new Map<string, string>();
  if (principal !== null) {
    headers.set('x-ms-client-principal', principal);
  }
  if (requestId !== undefined) {
    headers.set('x-request-id', requestId);
  }
  const params = new URLSearchParams(query);
  return {
    headers: { get: (k: string) => headers.get(k.toLowerCase()) ?? null },
    query: params,
    params: {},
  } as unknown as HttpRequest;
}

function context() {
  const logs: string[] = [];
  const errors: string[] = [];
  const ctx = {
    invocationId: 'inv-9',
    log: (...args: unknown[]) => logs.push(args.map(String).join(' ')),
    error: (...args: unknown[]) => errors.push(args.map(String).join(' ')),
  } as unknown as InvocationContext;
  return { ctx, logs, errors };
}

function device(overrides: Partial<Device> = {}): Device {
  return {
    id: DEVICE,
    userId: USER_ID,
    name: 'Backyard Smoker',
    model: 'MeatGeek V1',
    isActive: true,
    ...overrides,
  };
}

function setup() {
  const devices = new FakeDevicesContainer();
  const temperatures = new FakeTemperaturesContainer();
  const cooks = new FakeCooksContainer();
  const getDevicesRepository = jest.fn(() => new DevicesRepository(devices.asContainer()));
  const getCooksRepository = jest.fn(
    () => new CooksRepository(cooks.asContainer(), storedCookRules)
  );
  const getTemperaturesRepository = jest.fn(
    () => new TemperaturesRepository(temperatures.asContainer())
  );
  const deps: TemperatureHistoryHandlerDeps = {
    resolvePrincipal: principalFromRequest,
    getDevicesRepository,
    getTemperaturesRepository,
    getCooksRepository,
  };
  return {
    devices,
    temperatures,
    cooks,
    deps,
    getDevicesRepository,
    getTemperaturesRepository,
    getCooksRepository,
  };
}

/** An owned device with `count` readings, one second apart from 16:00:00. */
function ownedWithReadings(count: number) {
  const fixture = setup();
  fixture.devices.seed(device());
  for (let i = 0; i < count; i += 1) {
    const enqueuedTime = new Date(Date.UTC(2026, 7, 14, 16, 0, i)).toISOString();
    fixture.temperatures.seed(
      routedDocument({
        deviceId: DEVICE,
        enqueuedTime,
        body: { deviceId: DEVICE, timestamp: enqueuedTime, smokerTemp: 200 + i },
      })
    );
  }
  return fixture;
}

function header(response: HttpResponseInit, name: string): string | undefined {
  return (response.headers as Record<string, string> | undefined)?.[name];
}

function page(response: HttpResponseInit): TemperatureHistoryResponse {
  return response.jsonBody as TemperatureHistoryResponse;
}

/** Every key at any depth of `value`. */
function keysDeep(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysDeep);
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, inner]) => [key, ...keysDeep(inner)]);
  }
  return [];
}

const ALL_CHARGES = String(READ_CHARGE + TEMPERATURES_QUERY_CHARGE);

describe('GET /temperatures/history', () => {
  it('200: a page of an owned device, oldest first, with limit and hasMore and no token', async () => {
    const { deps, temperatures } = ownedWithReadings(3);
    const { ctx } = context();

    const response = await getTemperatureHistoryHandler(request({ deviceId: DEVICE }), ctx, deps);

    expect(response.status).toBe(200);
    expect(response.jsonBody).toEqual({
      readings: [
        { deviceId: DEVICE, timestamp: '2026-08-14T16:00:00.000Z', smokerTemp: 200 },
        { deviceId: DEVICE, timestamp: '2026-08-14T16:00:01.000Z', smokerTemp: 201 },
        { deviceId: DEVICE, timestamp: '2026-08-14T16:00:02.000Z', smokerTemp: 202 },
      ],
      limit: 100,
      hasMore: false,
    });
    expect(header(response, REQUEST_CHARGE_HEADER)).toBe(ALL_CHARGES);
    expect(header(response, 'X-Request-ID')).toBe('inv-9');
    expect(temperatures.queries).toHaveLength(1);
  });

  it("echoes the caller's X-Request-ID", async () => {
    const { deps } = ownedWithReadings(1);

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE }, encodedPrincipal(OID), 'caller-req-1'),
      context().ctx,
      deps
    );

    expect(header(response, 'X-Request-ID')).toBe('caller-req-1');
  });

  it('runs one single-partition page query with the normalised filter, maxItemCount = limit, and no COUNT, OFFSET or LIMIT', async () => {
    const { deps, temperatures } = ownedWithReadings(1);

    await getTemperatureHistoryHandler(
      request({
        deviceId: DEVICE,
        // Offsets and second precision normalise to UTC with milliseconds.
        startTime: '2026-08-14T18:00:00+02:00',
        endTime: '2026-08-14T17:00:00Z',
        limit: '25',
      }),
      context().ctx,
      deps
    );

    const where =
      'c.deviceId = @deviceId AND c.SystemProperties["iothub-connection-device-id"] = @deviceId ' +
      'AND IS_OBJECT(c.Body) ' +
      'AND c.SystemProperties["iothub-enqueuedtime"] >= @startTime ' +
      'AND c.SystemProperties["iothub-enqueuedtime"] < @endTime';
    expect(temperatures.queries).toHaveLength(1);
    const [pageQuery] = temperatures.queries;
    expect(pageQuery.query).toBe(
      `SELECT * FROM c WHERE ${where} ` +
        'ORDER BY c.deviceId ASC, c.SystemProperties["iothub-enqueuedtime"] ASC'
    );
    expect(pageQuery.parameters).toEqual([
      { name: '@deviceId', value: DEVICE },
      { name: '@startTime', value: '2026-08-14T16:00:00.000Z' },
      { name: '@endTime', value: '2026-08-14T17:00:00.000Z' },
    ]);
    expect(pageQuery.options).toEqual({
      partitionKey: DEVICE,
      maxItemCount: 25,
      continuationToken: undefined,
    });
  });

  it('never issues a COUNT query, on any page', async () => {
    const { deps, temperatures } = ownedWithReadings(5);
    let continuationToken: string | undefined;
    do {
      const response = await getTemperatureHistoryHandler(
        request({
          deviceId: DEVICE,
          limit: '2',
          ...(continuationToken ? { continuationToken } : {}),
        }),
        context().ctx,
        deps
      );
      continuationToken = page(response).continuationToken;
    } while (continuationToken !== undefined);

    expect(temperatures.queries).toHaveLength(3);
    for (const query of temperatures.queries) {
      expect(query.query).not.toMatch(/COUNT|OFFSET|LIMIT/);
    }
  });

  it('round-trips the continuation token: each page resumes where the last ended, and the last has no token', async () => {
    const { deps, temperatures } = ownedWithReadings(5);
    const run = (continuationToken?: string) =>
      getTemperatureHistoryHandler(
        request({
          deviceId: DEVICE,
          limit: '2',
          ...(continuationToken !== undefined ? { continuationToken } : {}),
        }),
        context().ctx,
        deps
      );

    const first = page(await run());
    expect(first.readings.map(r => r.smokerTemp)).toEqual([200, 201]);
    expect(first).toMatchObject({ limit: 2, hasMore: true });
    expect(first.continuationToken).toEqual(expect.any(String));

    const second = page(await run(first.continuationToken));
    expect(second.readings.map(r => r.smokerTemp)).toEqual([202, 203]);
    expect(second).toMatchObject({ limit: 2, hasMore: true });

    const last = page(await run(second.continuationToken));
    expect(last.readings.map(r => r.smokerTemp)).toEqual([204]);
    expect(last).toEqual({ readings: last.readings, limit: 2, hasMore: false });
    expect(last).not.toHaveProperty('continuationToken');

    // The token reached the SDK exactly as the previous page returned it.
    expect(temperatures.queries.map(q => q.options['continuationToken'])).toEqual([
      undefined,
      first.continuationToken,
      second.continuationToken,
    ]);
  });

  it('200 with an empty page and no token for an owned device with no readings, not 404', async () => {
    const { devices, deps } = setup();
    devices.seed(device());

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(200);
    expect(response.jsonBody).toEqual({ readings: [], limit: 100, hasMore: false });
    expect(header(response, REQUEST_CHARGE_HEADER)).toBe(ALL_CHARGES);
  });

  it('never returns a document whose SystemProperties device id differs from the partition, and ignores Body.deviceId', async () => {
    const { devices, temperatures, deps } = setup();
    devices.seed(device());
    temperatures.seed(
      routedDocument({
        deviceId: DEVICE,
        enqueuedTime: '2026-08-14T16:00:00.000Z',
        systemDeviceId: 'intruder',
        body: { deviceId: DEVICE, timestamp: '2026-08-14T16:00:00.000Z', smokerTemp: 999 },
      })
    );
    temperatures.seed(
      routedDocument({
        deviceId: DEVICE,
        enqueuedTime: '2026-08-14T16:00:01.000Z',
        body: {
          deviceId: 'spoofed-device',
          timestamp: '2026-08-14T16:00:01.000Z',
          smokerTemp: 250,
        },
      })
    );

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE }),
      context().ctx,
      deps
    );

    expect(page(response)).toEqual({
      readings: [{ deviceId: DEVICE, timestamp: '2026-08-14T16:00:01.000Z', smokerTemp: 250 }],
      limit: 100,
      hasMore: false,
    });
    const text = JSON.stringify(response.jsonBody);
    expect(text).not.toContain('intruder');
    expect(text).not.toContain('spoofed-device');
    expect(text).not.toContain('999');
  });

  it('no _-prefixed key in any reading', async () => {
    const { deps } = ownedWithReadings(3);

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE }),
      context().ctx,
      deps
    );

    expect(page(response).readings).toHaveLength(3);
    expect(keysDeep(response.jsonBody).filter(key => key.startsWith('_'))).toEqual([]);
    for (const key of ['SystemProperties', 'Properties', 'iothub_name', 'Body', 'id']) {
      expect(keysDeep(response.jsonBody)).not.toContain(key);
    }
  });

  it('401 without a principal, before any read', async () => {
    const { deps, getDevicesRepository, getTemperaturesRepository, devices, temperatures } =
      setup();

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE }, null),
      context().ctx,
      deps
    );

    expect(response.status).toBe(401);
    expect(response.jsonBody).toMatchObject({
      error: 'UNAUTHENTICATED',
      reason: 'principal_header_missing',
    });
    expect(getDevicesRepository).not.toHaveBeenCalled();
    expect(getTemperaturesRepository).not.toHaveBeenCalled();
    expect(devices.calls).toEqual([]);
    expect(temperatures.queries).toEqual([]);
    expect(header(response, REQUEST_CHARGE_HEADER)).toBeUndefined();
  });

  it('401 for an unparseable principal, even with an invalid query', async () => {
    const { deps, getDevicesRepository } = setup();

    const response = await getTemperatureHistoryHandler(
      request({ limit: 'x' }, '%%%'),
      context().ctx,
      deps
    );

    expect(response.status).toBe(401);
    expect(getDevicesRepository).not.toHaveBeenCalled();
  });

  const CASES: Array<[string, Record<string, string>]> = [
    ['deviceId missing', {}],
    ['deviceId empty', { deviceId: '' }],
    ['deviceId with a space', { deviceId: 'has space' }],
    ['deviceId with a slash', { deviceId: 'a/b' }],
    ['deviceId of 129 characters', { deviceId: 'x'.repeat(129) }],
    ['cookId empty', { deviceId: DEVICE, cookId: '' }],
    ['cookId of 129 characters', { deviceId: DEVICE, cookId: 'c'.repeat(129) }],
    ['startTime not a date', { deviceId: DEVICE, startTime: 'yesterday' }],
    ['startTime empty', { deviceId: DEVICE, startTime: '' }],
    ['endTime not a date', { deviceId: DEVICE, endTime: '2026-13-45T99:00:00Z' }],
    [
      'startTime equal to endTime',
      { deviceId: DEVICE, startTime: '2026-08-14T16:00:00Z', endTime: '2026-08-14T16:00:00.000Z' },
    ],
    [
      'startTime after endTime',
      { deviceId: DEVICE, startTime: '2026-08-14T17:00:00Z', endTime: '2026-08-14T16:00:00Z' },
    ],
    ['limit not an integer', { deviceId: DEVICE, limit: '10.5' }],
    ['limit not a number', { deviceId: DEVICE, limit: 'ten' }],
    ['limit empty', { deviceId: DEVICE, limit: '' }],
    ['limit of 0', { deviceId: DEVICE, limit: '0' }],
    ['limit of 1001', { deviceId: DEVICE, limit: '1001' }],
    ['limit of 5000 (the old maximum)', { deviceId: DEVICE, limit: '5000' }],
    ['continuationToken empty', { deviceId: DEVICE, continuationToken: '' }],
    ['offset=0', { deviceId: DEVICE, offset: '0' }],
    ['offset=100', { deviceId: DEVICE, offset: '100' }],
    ['offset empty', { deviceId: DEVICE, offset: '' }],
  ];

  it.each(CASES)('400 VALIDATION_ERROR for %s, with no Cosmos call', async (_name, query) => {
    const { deps, devices, temperatures, getDevicesRepository } = setup();

    const response = await getTemperatureHistoryHandler(
      request(query, encodedPrincipal(OID), 'caller-req-400'),
      context().ctx,
      deps
    );

    expect(response.status).toBe(400);
    expect(response.jsonBody).toMatchObject({ error: 'VALIDATION_ERROR', requestId: 'inv-9' });
    expect(header(response, REQUEST_CHARGE_HEADER)).toBeUndefined();
    expect(header(response, 'X-Request-ID')).toBe('caller-req-400');
    expect(getDevicesRepository).not.toHaveBeenCalled();
    expect(devices.calls).toEqual([]);
    expect(temperatures.queries).toEqual([]);
  });

  it('names offset in the 400, even alongside a token', async () => {
    const { deps } = ownedWithReadings(1);

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE, offset: '0', continuationToken: 'fake-history-token:0' }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(400);
    expect((response.jsonBody as { message: string }).message).toMatch(/^offset /);
  });

  it('accepts the bounds of limit (1 and 1000)', async () => {
    for (const limit of ['1', '1000']) {
      const { deps, temperatures } = ownedWithReadings(2);
      const response = await getTemperatureHistoryHandler(
        request({ deviceId: DEVICE, limit }),
        context().ctx,
        deps
      );
      expect(response.status).toBe(200);
      expect(page(response).limit).toBe(Number(limit));
      expect(page(response).readings).toHaveLength(Math.min(2, Number(limit)));
      expect(temperatures.queries[0].options['maxItemCount']).toBe(Number(limit));
    }
  });

  it('400 VALIDATION_ERROR, not 500, for a token Cosmos refuses, charging both calls and leaking nothing', async () => {
    const { deps, temperatures } = ownedWithReadings(3);
    const { ctx, errors, logs } = context();

    const response = await getTemperatureHistoryHandler(
      request(
        { deviceId: DEVICE, continuationToken: 'garbled{"not":"a token"' },
        encodedPrincipal(OID),
        'caller-req-token'
      ),
      ctx,
      deps
    );

    expect(response.status).toBe(400);
    expect(response.jsonBody).toEqual({
      error: 'VALIDATION_ERROR',
      message: expect.stringContaining('continuationToken'),
      requestId: 'inv-9',
    });
    expect(header(response, 'X-Request-ID')).toBe('caller-req-token');
    expect(header(response, REQUEST_CHARGE_HEADER)).toBe(ALL_CHARGES);
    expect(temperatures.queries).toHaveLength(1);
    expect(errors).toEqual([]);
    const everything = [JSON.stringify(response), ...logs].join('\n');
    expect(everything).not.toContain(FAKE_ACCOUNT_ENDPOINT);
  });

  it('404 DEVICE_NOT_FOUND for foreign and unknown devices, byte-identical, without reading temperatures', async () => {
    const foreign = setup();
    foreign.devices.seed(device({ userId: OTHER_USER_ID }));
    foreign.temperatures.seed(
      routedDocument({ deviceId: DEVICE, enqueuedTime: '2026-08-14T16:00:00.000Z' })
    );
    const unknown = setup();

    const foreignResponse = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE }),
      context().ctx,
      foreign.deps
    );
    const unknownResponse = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE }),
      context().ctx,
      unknown.deps
    );

    for (const [response, fixture] of [
      [foreignResponse, foreign],
      [unknownResponse, unknown],
    ] as const) {
      expect(response.status).toBe(404);
      expect(response.jsonBody).toEqual({
        error: 'DEVICE_NOT_FOUND',
        message: 'Device not found',
        requestId: 'inv-9',
      });
      expect(header(response, REQUEST_CHARGE_HEADER)).toBe(String(READ_CHARGE));
      expect(fixture.temperatures.queries).toEqual([]);
    }
    expect(JSON.stringify(unknownResponse.jsonBody)).toBe(JSON.stringify(foreignResponse.jsonBody));
  });

  it('500 when the ownership read fails, charging the ownership read', async () => {
    const { devices, temperatures, deps } = setup();
    devices.seed(device());
    devices.failNext('read', 503);
    const { ctx, errors } = context();

    const response = await getTemperatureHistoryHandler(request({ deviceId: DEVICE }), ctx, deps);

    expect(response.status).toBe(500);
    expect(header(response, REQUEST_CHARGE_HEADER)).toBe(String(READ_CHARGE));
    expect(errors.join('\n')).toContain('cosmos_status_503');
    expect(temperatures.queries).toEqual([]);
  });

  it('500 when the page query fails, charging both calls, leaking no endpoint, database name, or claim', async () => {
    const { deps, temperatures } = ownedWithReadings(1);
    temperatures.failNext(503);
    const { ctx, errors, logs } = context();

    const response = await getTemperatureHistoryHandler(request({ deviceId: DEVICE }), ctx, deps);

    expect(response.status).toBe(500);
    expect(response.jsonBody).toEqual({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to retrieve temperature history',
      requestId: 'inv-9',
    });
    expect(header(response, REQUEST_CHARGE_HEADER)).toBe(ALL_CHARGES);
    expect(temperatures.queries).toHaveLength(1);
    const everything = [JSON.stringify(response), ...errors, ...logs].join('\n');
    for (const secret of [FAKE_ACCOUNT_ENDPOINT, 'documents.azure.com', OID, TID, 'meatgeek-v2']) {
      expect(everything).not.toContain(secret);
    }
    expect(errors.join('\n')).toContain('cosmos_status_503');
  });

  it('500, not 400, when a page with a token fails with a non-400 status', async () => {
    const { deps, temperatures } = ownedWithReadings(3);
    temperatures.failNext(503);

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE, continuationToken: 'fake-history-token:1' }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(500);
  });

  it('500, not 400, when a page with a token fails at the network (ECONNRESET), leaking no endpoint', async () => {
    const { deps, temperatures } = ownedWithReadings(3);
    temperatures.failNext('ECONNRESET');
    const { ctx, errors, logs } = context();

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE, continuationToken: 'fake-history-token:1' }),
      ctx,
      deps
    );

    expect(response.status).toBe(500);
    expect(response.jsonBody).toEqual({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to retrieve temperature history',
      requestId: 'inv-9',
    });
    expect(errors).not.toEqual([]);
    const everything = [JSON.stringify(response), ...errors, ...logs].join('\n');
    expect(everything).not.toContain(FAKE_ACCOUNT_ENDPOINT);
  });
});

describe('GET /temperatures/history: the claim bound (HAR-136)', () => {
  /** Readings at 16:00:00 … 16:00:09; the device was claimed at 16:00:05. */
  function claimedMidway() {
    const fixture = ownedWithReadings(10);
    fixture.devices.seed(device({ claimedAt: '2026-08-14T16:00:05.000Z' }));
    return fixture;
  }
  const times = (response: HttpResponseInit) => page(response).readings.map(r => r.timestamp);

  it('a startTime before claimedAt returns only readings from claimedAt on', async () => {
    const { deps, temperatures } = claimedMidway();

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE, startTime: '2026-08-14T15:00:00.000Z' }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(200);
    expect(times(response)).toEqual([
      '2026-08-14T16:00:05.000Z',
      '2026-08-14T16:00:06.000Z',
      '2026-08-14T16:00:07.000Z',
      '2026-08-14T16:00:08.000Z',
      '2026-08-14T16:00:09.000Z',
    ]);
    // The effective startTime is claimedAt, inside the query.
    expect(temperatures.queries[0].parameters).toContainEqual({
      name: '@startTime',
      value: '2026-08-14T16:00:05.000Z',
    });
  });

  it('no startTime at all is bounded the same way', async () => {
    const { deps } = claimedMidway();

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE }),
      context().ctx,
      deps
    );

    expect(times(response)[0]).toBe('2026-08-14T16:00:05.000Z');
    expect(times(response)).toHaveLength(5);
  });

  it('a startTime after claimedAt is unchanged', async () => {
    const { deps, temperatures } = claimedMidway();

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE, startTime: '2026-08-14T16:00:08.000Z' }),
      context().ctx,
      deps
    );

    expect(times(response)).toEqual(['2026-08-14T16:00:08.000Z', '2026-08-14T16:00:09.000Z']);
    expect(temperatures.queries[0].parameters).toContainEqual({
      name: '@startTime',
      value: '2026-08-14T16:00:08.000Z',
    });
  });

  it('pages stay right: the bound is in the query, so limit counts only bounded readings', async () => {
    const { deps } = claimedMidway();

    const first = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE, limit: '3' }),
      context().ctx,
      deps
    );
    const second = await getTemperatureHistoryHandler(
      request({
        deviceId: DEVICE,
        limit: '3',
        continuationToken: page(first).continuationToken ?? '',
      }),
      context().ctx,
      deps
    );

    expect(times(first)).toEqual([
      '2026-08-14T16:00:05.000Z',
      '2026-08-14T16:00:06.000Z',
      '2026-08-14T16:00:07.000Z',
    ]);
    expect(page(first).hasMore).toBe(true);
    expect(times(second)).toEqual(['2026-08-14T16:00:08.000Z', '2026-08-14T16:00:09.000Z']);
    expect(page(second).hasMore).toBe(false);
  });

  it('a window that ends before claimedAt is an empty page', async () => {
    const { deps } = claimedMidway();

    const response = await getTemperatureHistoryHandler(
      request({
        deviceId: DEVICE,
        startTime: '2026-08-14T16:00:00.000Z',
        endTime: '2026-08-14T16:00:03.000Z',
      }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(200);
    expect(page(response).readings).toEqual([]);
  });

  it('a device without claimedAt (registered before HAR-145 removed POST /devices) is not bounded', async () => {
    const { deps, temperatures } = ownedWithReadings(3);

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE }),
      context().ctx,
      deps
    );

    expect(times(response)).toHaveLength(3);
    expect(temperatures.queries[0].parameters).toEqual([{ name: '@deviceId', value: DEVICE }]);
  });
});

describe("GET /temperatures/history?cookId: the Cook's time window (#588)", () => {
  const COOK_ID = 'cook-588';
  const times = (response: HttpResponseInit) => page(response).readings.map(r => r.timestamp);

  /**
   * Readings at 16:00:00 … 16:00:09. The first two after the start carry no
   * cook id (the device has not heard of the Cook yet); the rest carry
   * `tagged`. The Cook ran from 16:00:02 to 16:00:06.
   */
  function cookOnDevice(
    cookOverrides: Record<string, unknown> = {},
    tagged: (second: number) => string | undefined = s => (s >= 4 ? COOK_ID : undefined)
  ) {
    const fixture = setup();
    fixture.devices.seed(device());
    for (let second = 0; second < 10; second += 1) {
      const enqueuedTime = new Date(Date.UTC(2026, 7, 14, 16, 0, second)).toISOString();
      const cookId = tagged(second);
      fixture.temperatures.seed(
        routedDocument({
          deviceId: DEVICE,
          enqueuedTime,
          body: {
            deviceId: DEVICE,
            timestamp: enqueuedTime,
            smokerTemp: 200 + second,
            ...(cookId !== undefined ? { cookId } : {}),
          },
        })
      );
    }
    fixture.cooks.seed({
      id: COOK_ID,
      userId: USER_ID,
      deviceId: DEVICE,
      status: 'completed',
      startTime: '2026-08-14T16:00:02.000Z',
      endTime: '2026-08-14T16:00:06.000Z',
      ...cookOverrides,
    });
    return fixture;
  }

  it("returns every Reading in [startTime, endTime) from the Cook's Device, tagged or not", async () => {
    // Untagged just after the start; tagged with the stopped Cook just after the stop.
    const { deps, temperatures } = cookOnDevice();

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE, cookId: COOK_ID }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(200);
    expect(times(response)).toEqual([
      '2026-08-14T16:00:02.000Z',
      '2026-08-14T16:00:03.000Z',
      '2026-08-14T16:00:04.000Z',
      '2026-08-14T16:00:05.000Z',
    ]);
    expect(header(response, REQUEST_CHARGE_HEADER)).toBe(
      String(READ_CHARGE + COOKS_READ_CHARGE + TEMPERATURES_QUERY_CHARGE)
    );
    // The window is in the one query, on the (deviceId, enqueued time) index.
    expect(temperatures.queries).toHaveLength(1);
    const [pageQuery] = temperatures.queries;
    expect(pageQuery.query).not.toContain('cookId');
    expect(pageQuery.query).toContain(
      'ORDER BY c.deviceId ASC, c.SystemProperties["iothub-enqueuedtime"] ASC'
    );
    expect(pageQuery.parameters).toEqual([
      { name: '@deviceId', value: DEVICE },
      { name: '@startTime', value: '2026-08-14T16:00:02.000Z' },
      { name: '@endTime', value: '2026-08-14T16:00:06.000Z' },
    ]);
  });

  it('ignores the device tag: a Reading tagged with another cook inside the window is included', async () => {
    const { deps } = cookOnDevice({}, () => 'some-other-cook');

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE, cookId: COOK_ID }),
      context().ctx,
      deps
    );

    expect(times(response)).toHaveLength(4);
    expect(page(response).readings[0].cookId).toBe('some-other-cook');
  });

  it('an Active Cook is open: every Reading from its startTime on', async () => {
    const { deps, temperatures } = cookOnDevice({ status: 'active', endTime: undefined });

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE, cookId: COOK_ID }),
      context().ctx,
      deps
    );

    expect(times(response)).toHaveLength(8);
    expect(times(response)[0]).toBe('2026-08-14T16:00:02.000Z');
    expect(temperatures.queries[0].parameters).toEqual([
      { name: '@deviceId', value: DEVICE },
      { name: '@startTime', value: '2026-08-14T16:00:02.000Z' },
    ]);
  });

  it('narrows to the requested startTime and endTime inside the window, never widens it', async () => {
    const { deps } = cookOnDevice();

    const narrower = await getTemperatureHistoryHandler(
      request({
        deviceId: DEVICE,
        cookId: COOK_ID,
        startTime: '2026-08-14T16:00:03.000Z',
        endTime: '2026-08-14T16:00:05.000Z',
      }),
      context().ctx,
      deps
    );
    const wider = await getTemperatureHistoryHandler(
      request({
        deviceId: DEVICE,
        cookId: COOK_ID,
        startTime: '2026-08-14T15:00:00.000Z',
        endTime: '2026-08-14T17:00:00.000Z',
      }),
      context().ctx,
      deps
    );

    expect(times(narrower)).toEqual(['2026-08-14T16:00:03.000Z', '2026-08-14T16:00:04.000Z']);
    expect(times(wider)).toEqual([
      '2026-08-14T16:00:02.000Z',
      '2026-08-14T16:00:03.000Z',
      '2026-08-14T16:00:04.000Z',
      '2026-08-14T16:00:05.000Z',
    ]);
  });

  it('a requested window outside the Cook is an empty page', async () => {
    const { deps } = cookOnDevice();

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE, cookId: COOK_ID, startTime: '2026-08-14T16:00:07.000Z' }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(200);
    expect(page(response)).toEqual({ readings: [], limit: 100, hasMore: false });
  });

  it('still starts no earlier than the claim (HAR-136)', async () => {
    const { deps, devices } = cookOnDevice();
    devices.seed(device({ claimedAt: '2026-08-14T16:00:04.000Z' }));

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE, cookId: COOK_ID }),
      context().ctx,
      deps
    );

    expect(times(response)).toEqual(['2026-08-14T16:00:04.000Z', '2026-08-14T16:00:05.000Z']);
  });

  it('pages through the window with the continuation token', async () => {
    const { deps } = cookOnDevice();

    const first = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE, cookId: COOK_ID, limit: '3' }),
      context().ctx,
      deps
    );
    const second = await getTemperatureHistoryHandler(
      request({
        deviceId: DEVICE,
        cookId: COOK_ID,
        limit: '3',
        continuationToken: page(first).continuationToken ?? '',
      }),
      context().ctx,
      deps
    );

    expect(times(first)).toHaveLength(3);
    expect(page(first).hasMore).toBe(true);
    expect(times(second)).toEqual(['2026-08-14T16:00:05.000Z']);
    expect(page(second).hasMore).toBe(false);
  });

  const NOT_FOUND_CASES: Array<[string, string, (fixture: ReturnType<typeof setup>) => void]> = [
    ['an unknown cook id', COOK_ID, () => undefined],
    [
      "another user's cook",
      COOK_ID,
      fixture =>
        fixture.cooks.seed({
          id: COOK_ID,
          userId: OTHER_USER_ID,
          deviceId: DEVICE,
          status: 'active',
          startTime: '2026-08-14T16:00:02.000Z',
        }),
    ],
    [
      'a cook of another device',
      COOK_ID,
      fixture =>
        fixture.cooks.seed({
          id: COOK_ID,
          userId: USER_ID,
          deviceId: 'smoker-2',
          status: 'active',
          startTime: '2026-08-14T16:00:02.000Z',
        }),
    ],
    [
      'the device lock id',
      `active-device:${DEVICE}`,
      fixture => fixture.cooks.seedCookWithLock(USER_ID, DEVICE, 'cook-locked'),
    ],
  ];

  it.each(NOT_FOUND_CASES)(
    '404 NOT_FOUND for %s, charging both reads and never reading temperatures',
    async (_name, cookId, arrange) => {
      const fixture = setup();
      fixture.devices.seed(device());
      fixture.temperatures.seed(
        routedDocument({ deviceId: DEVICE, enqueuedTime: '2026-08-14T16:00:03.000Z' })
      );
      arrange(fixture);

      const { ctx, logs } = context();

      const response = await getTemperatureHistoryHandler(
        request({ deviceId: DEVICE, cookId }),
        ctx,
        fixture.deps
      );

      expect(response.status).toBe(404);
      expect(logs).toContain(
        `getTemperatureHistory cook not found (requestCharge=${READ_CHARGE + COOKS_READ_CHARGE} RU)`
      );
      expect(response.jsonBody).toEqual({
        error: 'NOT_FOUND',
        message: 'Cook not found',
        requestId: 'inv-9',
      });
      expect(header(response, REQUEST_CHARGE_HEADER)).toBe(String(READ_CHARGE + COOKS_READ_CHARGE));
      expect(fixture.cooks.reads).toEqual([{ id: cookId, partitionKey: USER_ID }]);
      expect(fixture.temperatures.queries).toEqual([]);
    }
  );

  it('404 DEVICE_NOT_FOUND for a device the caller does not own, before reading the cook', async () => {
    const fixture = cookOnDevice();
    fixture.devices.seed(device({ userId: OTHER_USER_ID }));

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE, cookId: COOK_ID }),
      context().ctx,
      fixture.deps
    );

    expect(response.status).toBe(404);
    expect((response.jsonBody as { error: string }).error).toBe('DEVICE_NOT_FOUND');
    expect(fixture.cooks.reads).toEqual([]);
  });

  it('without cookId, the cooks container is never read', async () => {
    const { deps, getCooksRepository } = ownedWithReadings(2);

    await getTemperatureHistoryHandler(request({ deviceId: DEVICE }), context().ctx, deps);

    expect(getCooksRepository).not.toHaveBeenCalled();
  });

  it('500 for a stored cook whose startTime does not parse, never an unbounded page', async () => {
    const { deps, temperatures } = cookOnDevice({ startTime: 'not-a-date' });

    const response = await getTemperatureHistoryHandler(
      request({ deviceId: DEVICE, cookId: COOK_ID }),
      context().ctx,
      deps
    );

    expect(response.status).toBe(500);
    expect(temperatures.queries).toEqual([]);
  });
});

describe('withinCookWindow (#588)', () => {
  const START = '2026-08-14T16:00:02.000Z';
  const END = '2026-08-14T16:00:06.000Z';

  it('an Active Cook with no requested endTime has no endTime key at all', () => {
    expect(withinCookWindow({ deviceId: DEVICE }, { startTime: START })).toStrictEqual({
      deviceId: DEVICE,
      startTime: START,
    });
  });

  it("normalises the Cook's stored times to the queried form", () => {
    expect(
      withinCookWindow(
        { deviceId: DEVICE },
        { startTime: '2026-08-14T18:00:02+02:00', endTime: '2026-08-14T16:00:06Z' }
      )
    ).toStrictEqual({ deviceId: DEVICE, startTime: START, endTime: END });
  });

  it('a requested endTime closes an Active Cook', () => {
    expect(
      withinCookWindow({ deviceId: DEVICE, endTime: END }, { startTime: START })
    ).toStrictEqual({ deviceId: DEVICE, startTime: START, endTime: END });
  });

  it('throws on a stored time that does not parse', () => {
    expect(() => withinCookWindow({ deviceId: DEVICE }, { startTime: 'not-a-date' })).toThrow(
      RangeError
    );
    expect(() =>
      withinCookWindow({ deviceId: DEVICE }, { startTime: START, endTime: 'never' })
    ).toThrow(RangeError);
  });
});
