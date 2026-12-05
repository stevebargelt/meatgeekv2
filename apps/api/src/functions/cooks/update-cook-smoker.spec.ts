/**
 * PUT /cooks/{cookId}/smoker-target and PUT /cooks/{cookId}/smoker-range
 * (#369), with NO Azure and NO credentials: the handlers run over the REAL
 * CooksRepository on the in-memory cooks container, read real base64
 * X-MS-CLIENT-PRINCIPAL headers through the real principal.ts, and are told
 * who owns a device by a fake. Nothing reads the wall clock.
 */
import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';
import type { Cook } from '@meatgeekv2/api-interfaces';

import { principalFromRequest } from '../../shared/auth/principal';
import { CooksRepository } from '../../shared/cosmos/cooks-repository';
import type { DeviceOwnership } from '../../shared/cosmos/devices-repository';
import {
  COOKS_READ_CHARGE,
  COOKS_WRITE_CHARGE,
  FakeCooksContainer,
} from '../../shared/cosmos/fake-cooks-container.testing';
import { REQUEST_CHARGE_HEADER } from '../../shared/cosmos/request-charge';
import {
  updateSmokerRangeHandler,
  updateSmokerTargetHandler,
  type UpdateCookSmokerDeps,
} from './update-cook-smoker';
import { storedCookRules } from './active-cook/active-cook';
import { COOK_CHANGED, signalROutput } from '../signalr/envelope';

const TID = 'tid-bbbb-2222';
const OID = 'oid-aaaa-1111';
const USER_ID = `${TID}:${OID}`;
const OTHER_OID = 'oid-zzzz-9999';
const COOK_ID = '3f4a5b6c-7d8e-4f9a-8b1c-2d3e4f5a6b7c';
const DEVICE = 'smoker-1';
const OWNERSHIP_CHARGE = 1;
const START = '2026-11-27T18:00:00.000Z';
const READY_AT = '2026-11-27T18:20:00.000Z';
const NOW = '2026-11-27T19:00:00.000Z';

function encodedPrincipal(oid: string): string {
  const payload = {
    claims: [
      { typ: 'http://schemas.microsoft.com/identity/claims/objectidentifier', val: oid },
      { typ: 'http://schemas.microsoft.com/identity/claims/tenantid', val: TID },
    ],
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

/** `body` is sent as JSON; a string is sent as it is (malformed JSON). */
function request(options: {
  body?: unknown;
  cookId?: string;
  principal?: string | null;
}): HttpRequest {
  const headers = new Map<string, string>();
  const principal = options.principal === undefined ? encodedPrincipal(OID) : options.principal;
  if (principal !== null) headers.set('x-ms-client-principal', principal);
  const raw = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  return {
    headers: { get: (k: string) => headers.get(k.toLowerCase()) ?? null },
    params: { cookId: options.cookId ?? COOK_ID },
    json: async () => JSON.parse(raw),
  } as unknown as HttpRequest;
}

function context(outputs: unknown[] = []): InvocationContext {
  const noop = () => undefined;
  return {
    invocationId: 'inv-369',
    log: noop,
    warn: noop,
    error: noop,
    extraOutputs: {
      set: (binding: unknown, value: unknown) => {
        expect(binding).toBe(signalROutput);
        outputs.push(value);
      },
    },
  } as unknown as InvocationContext;
}

class Harness {
  /** What each request set on the SignalR output (#760). */
  readonly sent: unknown[] = [];
  readonly container = new FakeCooksContainer();
  readonly repository = new CooksRepository(this.container.asContainer(), storedCookRules);
  ownership: DeviceOwnership['status'] = 'owned';
  readonly deps: UpdateCookSmokerDeps = {
    resolvePrincipal: principalFromRequest,
    now: () => new Date(NOW),
    getRepository: () => this.repository,
    getDeviceOwnership: async () =>
      ({ status: this.ownership, requestCharge: OWNERSHIP_CHARGE }) as DeviceOwnership,
  };

  /** A running cook at 225 °F ±25, Smoker Ready reached. */
  seed(overrides: Record<string, unknown> = {}): void {
    this.container.seed({
      id: COOK_ID,
      userId: USER_ID,
      deviceId: DEVICE,
      name: 'Weekend Brisket',
      status: 'active',
      startTime: START,
      targetTemps: { grill: 225 },
      smokerTargets: [{ temperature: 225, setAt: START }],
      smokerRange: 25,
      smokerReady: { state: 'ready', readyAt: READY_AT, temperature: 226 },
      smokerReadyStored: { seen: READY_AT },
      cuts: [],
      ...overrides,
    });
  }

  stored(): Record<string, unknown> {
    return this.container.peek(USER_ID, COOK_ID) as unknown as Record<string, unknown>;
  }

  target(body: unknown, options: Omit<Parameters<typeof request>[0], 'body'> = {}) {
    return updateSmokerTargetHandler(request({ body, ...options }), context(this.sent), this.deps);
  }

  range(body: unknown, options: Omit<Parameters<typeof request>[0], 'body'> = {}) {
    return updateSmokerRangeHandler(request({ body, ...options }), context(this.sent), this.deps);
  }
}

function cookOf(response: HttpResponseInit): Cook {
  return response.jsonBody as Cook;
}

function charge(response: HttpResponseInit): string | undefined {
  return (response.headers as Record<string, string> | undefined)?.[REQUEST_CHARGE_HEADER];
}

describe('PUT /cooks/{cookId}/smoker-target (#369)', () => {
  it("adds the Smoker Target to the history, makes Smoker Ready pending again and tells the cook's owner (#760)", async () => {
    const h = new Harness();
    h.seed();

    const response = await h.target({ smokerTarget: 275 });

    expect(response.status).toBe(200);
    const cook = cookOf(response);
    expect(cook.smokerTarget).toBe(275);
    expect(cook.smokerTargets).toEqual([
      { temperature: 225, setAt: START },
      { temperature: 275, setAt: NOW },
    ]);
    expect(cook.smokerRange).toBe(25);
    expect(cook.smokerReady).toEqual({ state: 'pending' });
    expect(h.stored()['targetTemps']).toEqual({ grill: 275 });
    // The rule's newest-seen Reading is kept, so no earlier Reading counts again.
    expect(h.stored()['smokerReadyStored']).toEqual({ seen: READY_AT });
    // Stored-only state never reaches the caller.
    expect(cook).not.toHaveProperty('smokerReadyStored');
    expect(cook).not.toHaveProperty('targetTemps');
    expect(h.sent).toEqual([
      [
        expect.objectContaining({
          target: COOK_CHANGED,
          userId: USER_ID,
          arguments: [
            expect.objectContaining({ correlation: { id: expect.any(String) }, payload: cook }),
          ],
        }),
      ],
    ]);
  });

  it('accepts the maximum Smoker Target, 1000', async () => {
    const h = new Harness();
    h.seed();

    const response = await h.target({ smokerTarget: 1000 });

    expect(response.status).toBe(200);
    expect(cookOf(response).smokerTarget).toBe(1000);
  });

  it('charges the reads and the write', async () => {
    const h = new Harness();
    h.seed();
    const response = await h.target({ smokerTarget: 250 });
    expect(charge(response)).toBe(
      String(COOKS_READ_CHARGE * 2 + OWNERSHIP_CHARGE + COOKS_WRITE_CHARGE)
    );
  });

  it.each<[string, unknown]>([
    ['malformed JSON', '{"smokerTarget":'],
    ['a non-object body', [275]],
    ['a missing smokerTarget', {}],
    ['another field', { smokerTarget: 275, smokerRange: 10 }],
    ['a string', { smokerTarget: '275' }],
    ['0', { smokerTarget: 0 }],
    ['above 1000', { smokerTarget: 1001 }],
  ])('rejects %s with 400 before any Cosmos call', async (_label, body) => {
    const h = new Harness();
    h.seed();
    const before = h.stored();

    const response = await h.target(body);

    expect(response.status).toBe(400);
    expect(response.jsonBody).toMatchObject({ error: 'VALIDATION_ERROR' });
    expect(charge(response)).toBeUndefined();
    expect(h.stored()).toEqual(before);
  });
});

describe('PUT /cooks/{cookId}/smoker-range (#369)', () => {
  it('writes nothing for the Smoker Range already set', async () => {
    const h = new Harness();
    h.seed();
    const before = h.stored();

    const response = await h.range({ smokerRange: 25 });

    expect(response.status).toBe(200);
    expect(h.stored()).toEqual(before);
    // Reads only: no write was charged.
    expect(charge(response)).toBe(String(COOKS_READ_CHARGE * 2 + OWNERSHIP_CHARGE));
  });

  it('accepts the maximum Smoker Range, 200', async () => {
    const h = new Harness();
    h.seed();

    const response = await h.range({ smokerRange: 200 });

    expect(response.status).toBe(200);
    expect(h.stored()['smokerRange']).toBe(200);
  });

  it.each<[string, unknown]>([
    ['a missing smokerRange', {}],
    ['another field', { smokerRange: 10, smokerTarget: 275 }],
    ['0', { smokerRange: 0 }],
    ['a negative range', { smokerRange: -5 }],
    ['above 200', { smokerRange: 201 }],
    ['not a number', { smokerRange: null }],
  ])('rejects %s with 400 before any Cosmos call', async (_label, body) => {
    const h = new Harness();
    h.seed();

    const response = await h.range(body);

    expect(response.status).toBe(400);
    expect(response.jsonBody).toMatchObject({ error: 'VALIDATION_ERROR' });
    expect(charge(response)).toBeUndefined();
  });
});

describe.each([
  [
    'smoker-target',
    (h: Harness, o: Parameters<Harness['target']>[1]) => h.target({ smokerTarget: 250 }, o),
  ],
  [
    'smoker-range',
    (h: Harness, o: Parameters<Harness['range']>[1]) => h.range({ smokerRange: 15 }, o),
  ],
] as const)('PUT /cooks/{cookId}/%s refusals (#369)', (_route, send) => {
  it('401 without a principal', async () => {
    const h = new Harness();
    h.seed();
    expect((await send(h, { principal: null })).status).toBe(401);
  });

  it('400 for a blank cook id', async () => {
    const h = new Harness();
    h.seed();
    expect((await send(h, { cookId: '  ' })).status).toBe(400);
  });

  it("404 for another user's cook, written nothing", async () => {
    const h = new Harness();
    h.seed();
    const before = h.stored();
    const response = await send(h, { principal: encodedPrincipal(OTHER_OID) });
    expect(response.status).toBe(404);
    expect(response.jsonBody).toMatchObject({ error: 'NOT_FOUND' });
    expect(h.stored()).toEqual(before);
  });

  it('409 COOK_NOT_ACTIVE for an ended cook', async () => {
    const h = new Harness();
    h.seed({ status: 'completed', endTime: NOW });
    const response = await send(h, {});
    expect(response.status).toBe(409);
    expect(response.jsonBody).toMatchObject({ error: 'COOK_NOT_ACTIVE' });
  });

  it('403 DEVICE_NOT_OWNED when the device is no longer the caller’s', async () => {
    const h = new Harness();
    h.seed();
    h.ownership = 'foreign';
    const before = h.stored();
    const response = await send(h, {});
    expect(response.status).toBe(403);
    expect(h.stored()).toEqual(before);
  });
});
