/**
 * PUT /cooks/{cookId}/targets (#240), with NO Azure and NO credentials.
 *
 * The handler runs over the REAL CooksRepository on the in-memory cooks
 * container (point reads and If-Match replaces), reads real base64
 * X-MS-CLIENT-PRINCIPAL headers through the real principal.ts, and is told who
 * owns a device by a fake. The re-arm cases then drive the real target rule
 * (recordTargetsReachedHandler) the way the Functions host does, so "reached
 * again on the next two readings" is the rule's own behaviour, not a copy.
 * Its alerts (#244) go to the owner's phones in a fake users container through
 * the real APNs client over a fake transport; nothing reads the wall clock.
 */
import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';
import type { Cook } from '@meatgeekv2/api-interfaces';

import { ApnsClient } from '../../shared/apns/apns-client';
import { principalFromRequest } from '../../shared/auth/principal';
import { CooksRepository } from '../../shared/cosmos/cooks-repository';
import type { DeviceOwnership } from '../../shared/cosmos/devices-repository';
import { FakeDevicesContainer } from '../../shared/cosmos/fake-devices-container.testing';
import { PushTokensRepository } from '../../shared/cosmos/push-tokens-repository';
import {
  COOKS_READ_CHARGE,
  COOKS_WRITE_CHARGE,
  FakeCooksContainer,
} from '../../shared/cosmos/fake-cooks-container.testing';
import { REQUEST_CHARGE_HEADER } from '../../shared/cosmos/request-charge';
import { cutsForTargets } from './cook-milestones';
import { CUT_ACCEPTED, CUT_REJECTIONS } from './cut-requests.testing';
import { recordTargetsReachedHandler } from './record-targets-reached';
import { FakeApnsTransport, noopMeter, phoneToken } from './targets-harness.testing';
import { updateCookTargetsHandler, type UpdateCookTargetsDeps } from './update-cook-targets';

const TID = 'tid-bbbb-2222';
const OID = 'oid-aaaa-1111';
const USER_ID = `${TID}:${OID}`;
const OTHER_OID = 'oid-zzzz-9999';
const COOK_ID = '3f4a5b6c-7d8e-4f9a-8b1c-2d3e4f5a6b7c';
const DEVICE = 'smoker-1';
const OWNERSHIP_CHARGE = 1;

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
  requestId?: string;
}): HttpRequest {
  const headers = new Map<string, string>();
  const principal = options.principal === undefined ? encodedPrincipal(OID) : options.principal;
  if (principal !== null) headers.set('x-ms-client-principal', principal);
  if (options.requestId !== undefined) headers.set('x-request-id', options.requestId);
  const raw = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
  return {
    headers: { get: (k: string) => headers.get(k.toLowerCase()) ?? null },
    params: { cookId: options.cookId ?? COOK_ID },
    json: async () => JSON.parse(raw),
  } as unknown as HttpRequest;
}

function context(): InvocationContext {
  const noop = () => undefined;
  return {
    invocationId: 'inv-240',
    log: noop,
    warn: noop,
    error: noop,
    extraOutputs: { set: noop },
  } as unknown as InvocationContext;
}

/** Reading n is stamped 5 s after reading n-1, as the device sends them. */
function at(n: number): string {
  return new Date(Date.UTC(2026, 10, 27, 18, 0, 0) + n * 5_000).toISOString();
}

class Harness {
  readonly container = new FakeCooksContainer();
  readonly repository = new CooksRepository(this.container.asContainer());
  ownership: DeviceOwnership['status'] = 'owned';
  readonly ownershipReads: Array<{ userId: string; deviceId: string }> = [];
  /** The time an alert is sent: the newest reading's time. */
  now = new Date(at(0));
  readonly pushTokens = new PushTokensRepository(
    new FakeDevicesContainer().asContainer(),
    () => this.now
  );
  readonly apple = new FakeApnsTransport();
  readonly deps: UpdateCookTargetsDeps = {
    resolvePrincipal: principalFromRequest,
    now: () => this.now,
    getRepository: () => this.repository,
    getDeviceOwnership: async (userId, deviceId) => {
      this.ownershipReads.push({ userId, deviceId });
      return { status: this.ownership, requestCharge: OWNERSHIP_CHARGE } as DeviceOwnership;
    },
  };

  seed(overrides: Partial<Cook> & Record<string, unknown> = {}): void {
    this.container.seed({
      id: COOK_ID,
      userId: USER_ID,
      deviceId: DEVICE,
      name: 'Weekend Brisket',
      status: 'active',
      startTime: at(0),
      meatType: 'brisket',
      targetTemps: { grill: 225, probe1: 203 },
      ...overrides,
    });
    this.container.seedLock(USER_ID, DEVICE, COOK_ID);
  }

  /** Saves `grill` as the Smoker Target and each `probeN` as a Cut on Food
   *  Port N with one Milestone (id `probeN`), as the bridge of #355 did. */
  put(
    targetTemps: Record<string, number>,
    options: Parameters<typeof request>[0] = {}
  ): Promise<HttpResponseInit> {
    return this.putRaw(bodyFor(targetTemps), options);
  }

  putRaw(body: unknown, options: Parameters<typeof request>[0] = {}): Promise<HttpResponseInit> {
    return updateCookTargetsHandler(request({ body, ...options }), context(), this.deps);
  }

  /** One batch of readings through the real target rule. */
  async readings(...readings: Array<{ n: number; smokerTemp?: number; food1Temp?: number }>) {
    const events = readings.map(({ n, ...temps }) => ({
      timestamp: at(n),
      cookId: COOK_ID,
      ...temps,
    }));
    const ctx = {
      ...context(),
      triggerMetadata: {
        systemPropertiesArray: readings.map(r => ({
          'iothub-connection-device-id': DEVICE,
          'iothub-enqueuedtime': at(r.n),
        })),
        enqueuedTimeUtcArray: readings.map(r => at(r.n)),
      },
    } as unknown as InvocationContext;
    this.now = new Date(at(Math.max(...readings.map(r => r.n))));
    await recordTargetsReachedHandler(events, ctx, {
      ownerOf: async deviceId => (deviceId === DEVICE ? USER_ID : undefined),
      getRepository: () => this.repository,
      getPushTokens: () => this.pushTokens,
      getApns: () =>
        new ApnsClient({
          transport: this.apple,
          tokens: { get: async () => 'provider.jwt.token' },
          host: 'api.sandbox.push.apple.com',
          bundleId: 'com.meatgeek.ios',
        }),
      getActivityChannels: () => {
        throw new Error('no lock screen in these tests');
      },
      temperatureUnitOf: async () => 'fahrenheit',
      now: () => this.now,
      meter: noopMeter,
    });
  }

  stored(): Record<string, unknown> {
    return this.container.peek(USER_ID, COOK_ID);
  }
}

/** The PUT body for per-probe targets: Cuts made as ./cook-milestones.ts `cutsForTargets` does. */
function bodyFor(targetTemps: Record<string, number>): Record<string, unknown> {
  const { grill, ...probes } = targetTemps;
  return {
    ...(grill !== undefined ? { smokerTarget: grill } : {}),
    cuts: cutsForTargets(probes, 'brisket'),
  };
}

/** The per-probe targets a cook (returned or stored) stands for: its Smoker
 *  Target as `grill`, each Cut's Milestone as `probeN`. `undefined` when none. */
function targetsOf(cook: Record<string, unknown> | Cook): Record<string, number> | undefined {
  const c = cook as {
    smokerTarget?: number;
    targetTemps?: Record<string, number>;
    cuts?: Cook['cuts'];
  };
  // A cook stored before Cuts keeps its probe targets in targetTemps.
  const targets: Record<string, number> = c.cuts === undefined ? { ...c.targetTemps } : {};
  const grill = c.smokerTarget ?? c.targetTemps?.['grill'];
  if (grill !== undefined) targets['grill'] = grill;
  for (const cut of c.cuts ?? []) {
    for (const m of cut.milestones) targets[`probe${cut.foodPort}`] = m.temperature;
  }
  return Object.keys(targets).length > 0 ? targets : undefined;
}

function bodyOf(response: HttpResponseInit): Record<string, unknown> {
  return response.jsonBody as Record<string, unknown>;
}

describe('PUT /cooks/{cookId}/targets', () => {
  it('sets, changes and clears targets in one save and returns the cook', async () => {
    const h = new Harness();
    h.seed();

    const response = await h.put({ probe1: 165, probe2: 160 }, { requestId: 'req-1' });

    expect(response.status).toBe(200);
    expect(response.headers).toMatchObject({ 'X-Request-ID': 'req-1' });
    const cook = bodyOf(response) as unknown as Cook;
    expect(cook.id).toBe(COOK_ID);
    // smoker target cleared (absent from the body), probe1 changed, probe2 added.
    expect(targetsOf(cook)).toEqual({ probe1: 165, probe2: 160 });
    expect(targetsOf(h.stored())).toEqual({ probe1: 165, probe2: 160 });
    expect(h.stored()['targetsPending']).toBeUndefined();
  });

  it('clears every target with an empty targetTemps', async () => {
    const h = new Harness();
    h.seed({ targetsReached: { grill: { reachedAt: at(2) } } });

    const response = await h.put({});

    expect(response.status).toBe(200);
    const cook = bodyOf(response) as unknown as Cook;
    expect(targetsOf(cook)).toBeUndefined();
    expect(h.stored()['targetsReached']).toBeUndefined();
    expect(cook.cuts).toEqual([]);
    expect(targetsOf(h.stored())).toBeUndefined();
  });

  it('lets the last save win', async () => {
    const h = new Harness();
    h.seed();

    await h.put({ probe1: 165 });
    await h.put({ probe1: 203, probe3: 145 });

    expect(targetsOf(h.stored())).toEqual({ probe1: 203, probe3: 145 });
  });

  it('charges the reads and the write it made', async () => {
    const h = new Harness();
    h.seed();

    const response = await h.put({ probe1: 165 });

    // The handler's point read, the ownership read, then the repository's
    // read-then-replace.
    expect(response.headers).toMatchObject({
      [REQUEST_CHARGE_HEADER]: String(
        COOKS_READ_CHARGE + OWNERSHIP_CHARGE + COOKS_READ_CHARGE + COOKS_WRITE_CHARGE
      ),
    });
  });

  describe('re-arming', () => {
    it('re-arms a channel whose target changes, and clears what it had pending', async () => {
      const h = new Harness();
      h.seed({
        targetsReached: { probe1: { reachedAt: at(2) } },
        targetsPending: { grill: at(3) },
      });

      const response = await h.put({ grill: 250, probe1: 165 });

      expect(bodyOf(response)['targetsReached']).toBeUndefined();
      expect(h.stored()['targetsReached']).toBeUndefined();
      expect(h.stored()['targetsPending']).toBeUndefined();
    });

    it('changes nothing when a target is saved with the value it has', async () => {
      const h = new Harness();
      h.seed({
        targetsReached: { probe1: { reachedAt: at(2) } },
        targetsPending: { grill: at(3) },
      });

      const response = await h.put({ grill: 225, probe1: 203 });

      expect(response.status).toBe(200);
      expect(h.stored()['targetsReached']).toEqual({ probe1: { reachedAt: at(2) } });
      expect(h.container.replaces).toEqual([]);
    });

    it('drops #237\'s smoker reach with the first change: Smoker Ready replaced it (#368)', async () => {
      const h = new Harness();
      h.seed({ targetsReached: { grill: { reachedAt: at(2) }, probe1: { reachedAt: at(2) } } });

      await h.put({ grill: 225, probe1: 165 });

      expect(h.stored()['targetsReached']).toBeUndefined();
    });

    it('clears the reached state of a cleared target', async () => {
      const h = new Harness();
      h.seed({ targetsReached: { probe1: { reachedAt: at(2) } } });

      await h.put({ grill: 225 });

      expect(h.stored()['targetsReached']).toBeUndefined();
    });

    it('lets a changed target be reached again, at the second reading after the change', async () => {
      const h = new Harness();
      h.seed({ targetTemps: { probe1: 165 } });
      await h.readings({ n: 1, food1Temp: 170 }, { n: 2, food1Temp: 171 });
      expect(h.stored()['targetsReached']).toEqual({ probe1: { reachedAt: at(2) } });

      // Wrap done: the finish target is set. It is not met yet.
      await h.put({ probe1: 203 });
      await h.readings({ n: 3, food1Temp: 190 });
      expect(h.stored()['targetsReached']).toBeUndefined();

      await h.readings({ n: 4, food1Temp: 203 }, { n: 5, food1Temp: 204 });
      expect(h.stored()['targetsReached']).toEqual({ probe1: { reachedAt: at(5) } });
    });

    it('alerts the new target when a changed target is reached again (#244)', async () => {
      const h = new Harness();
      await h.pushTokens.register(USER_ID, phoneToken(1));
      h.seed({ targetTemps: { probe1: 165 } });
      await h.readings({ n: 1, food1Temp: 170 }, { n: 2, food1Temp: 171 });
      expect(h.apple.titles()).toEqual(['Food 1 reached 165 °F']);

      await h.put({ probe1: 203 });
      await h.readings({ n: 3, food1Temp: 190 });
      expect(h.apple.titles()).toEqual(['Food 1 reached 165 °F']);

      await h.readings({ n: 4, food1Temp: 203 }, { n: 5, food1Temp: 204 });
      expect(h.apple.titles()).toEqual(['Food 1 reached 165 °F', 'Food 1 reached 203 °F']);
      expect(h.stored()['milestonesAlerted']).toEqual({ probe1: at(5) });
    });

    it('sends no alert for a reach whose target was changed before it was alerted (#244)', async () => {
      const h = new Harness();
      await h.pushTokens.register(USER_ID, phoneToken(1));
      h.seed({ targetTemps: { probe1: 165 } });
      h.apple.answers.set(phoneToken(1), 'no-answer');
      await expect(
        h.readings({ n: 1, food1Temp: 170 }, { n: 2, food1Temp: 171 })
      ).rejects.toThrow();
      expect(h.stored()['targetsAlerted']).toBeUndefined();

      // Apple answers again, but the target moved on before the retry.
      h.apple.answers.delete(phoneToken(1));
      await h.put({ probe1: 203 });
      await h.readings({ n: 3, food1Temp: 172 });

      expect(h.apple.titles()).toEqual(['Food 1 reached 165 °F']);
    });

    it('reaches a new target that is already met on the next two readings, not on one', async () => {
      const h = new Harness();
      h.seed({ targetTemps: { probe1: 203 } });
      // The probe sits at 181, below its target: nothing is pending.
      await h.readings({ n: 1, food1Temp: 181 });

      await h.put({ probe1: 175 });
      await h.readings({ n: 2, food1Temp: 181 });
      expect(h.stored()['targetsReached']).toBeUndefined();

      await h.readings({ n: 3, food1Temp: 181 });
      expect(h.stored()['targetsReached']).toEqual({ probe1: { reachedAt: at(3) } });
    });

    it('does not let a reading pending under the old target count towards the new one', async () => {
      const h = new Harness();
      h.seed({ targetTemps: { probe1: 180 } });
      await h.readings({ n: 1, food1Temp: 185 });
      expect(h.stored()['milestonesPending']).toEqual({ probe1: at(1) });

      await h.put({ probe1: 182 });
      await h.readings({ n: 2, food1Temp: 185 });
      expect(h.stored()['targetsReached']).toBeUndefined();

      await h.readings({ n: 3, food1Temp: 185 });
      expect(h.stored()['targetsReached']).toEqual({ probe1: { reachedAt: at(3) } });
    });

    it('does not count a redelivered reading already counted under the old target', async () => {
      const h = new Harness();
      h.seed({ targetTemps: { probe1: 165 } });
      await h.readings({ n: 1, food1Temp: 170 }, { n: 2, food1Temp: 171 });
      expect(h.stored()['targetsReached']).toEqual({ probe1: { reachedAt: at(2) } });

      const response = await h.put({ probe1: 168 });
      // The watermark is stored only, never returned.
      expect(bodyOf(response)).not.toHaveProperty('targetsSeen');
      expect(h.stored()['milestonesSeen']).toEqual({ probe1: at(2) });

      // The event hub delivers the same batch again: nothing new was read.
      await h.readings({ n: 1, food1Temp: 170 }, { n: 2, food1Temp: 171 });
      expect(h.stored()['targetsReached']).toBeUndefined();
      expect(h.stored()['milestonesPending']).toBeUndefined();

      await h.readings({ n: 3, food1Temp: 172 });
      expect(h.stored()['targetsReached']).toBeUndefined();
      await h.readings({ n: 4, food1Temp: 172 });
      expect(h.stored()['targetsReached']).toEqual({ probe1: { reachedAt: at(4) } });
      expect(h.stored()['milestonesSeen']).toBeUndefined();
    });

    it('keeps the watermark while a new reading is pending, even when the next falls short', async () => {
      const h = new Harness();
      h.seed({ targetTemps: { probe1: 165 } });
      await h.readings({ n: 1, food1Temp: 170 }, { n: 2, food1Temp: 171 });
      await h.put({ probe1: 168 });

      await h.readings({ n: 3, food1Temp: 170 });
      await h.readings({ n: 4, food1Temp: 160 });
      expect(h.stored()['milestonesPending']).toBeUndefined();

      // The old batch is delivered again after the pending reading went.
      await h.readings({ n: 1, food1Temp: 170 }, { n: 2, food1Temp: 171 });
      expect(h.stored()['targetsReached']).toBeUndefined();
      expect(h.stored()['milestonesPending']).toBeUndefined();
      expect(h.stored()['milestonesSeen']).toEqual({ probe1: at(2) });
    });

    it('keeps the watermark across a second change before any new reading', async () => {
      const h = new Harness();
      h.seed({ targetTemps: { probe1: 165 }, targetsReached: { probe1: { reachedAt: at(2) } } });

      await h.put({ probe1: 168 });
      await h.put({ probe1: 166 });
      await h.readings({ n: 1, food1Temp: 170 }, { n: 2, food1Temp: 171 });

      expect(h.stored()['milestonesSeen']).toEqual({ probe1: at(2) });
      expect(h.stored()['targetsReached']).toBeUndefined();
    });
  });

  describe('limits (as POST /cooks)', () => {
    async function expect400(body: unknown, message: string): Promise<void> {
      const h = new Harness();
      h.seed();

      const response = await h.putRaw(body);

      expect(response.status).toBe(400);
      expect(bodyOf(response)).toEqual({
        error: 'VALIDATION_ERROR',
        message,
        requestId: 'inv-240',
      });
      expect(h.container.reads).toEqual([]);
      expect(response.headers).not.toHaveProperty(REQUEST_CHARGE_HEADER);
    }

    it.each([
      [{ smokerTarget: -1, cuts: [] }, 'smokerTarget must be a number from 0 to 1000'],
      [{ smokerTarget: 1000.5, cuts: [] }, 'smokerTarget must be a number from 0 to 1000'],
      [{ smokerTarget: '200', cuts: [] }, 'smokerTarget must be a number from 0 to 1000'],
    ])('refuses %j with 400 VALIDATION_ERROR and makes no Cosmos call', async (body, message) => {
      await expect400(body, message);
    });

    // #517: every Cut and Milestone rule, with its exact message (the table is
    // shared with POST /cooks).
    it.each(CUT_REJECTIONS)(
      'refuses cuts with %s with 400 VALIDATION_ERROR and makes no Cosmos call',
      async (_label, cuts, message) => {
        await expect400({ cuts }, message);
      }
    );

    it.each(CUT_ACCEPTED)('saves cuts with %s', async (_label, cuts) => {
      const h = new Harness();
      h.seed();

      const response = await h.putRaw({ cuts });

      expect(response.status).toBe(200);
      expect(h.stored()['cuts']).toHaveLength((cuts as unknown[]).length);
    });

    it.each([
      ['{not json', 'Request body must be valid JSON'],
      [[], 'Request body must be a JSON object'],
      [{}, 'cuts is required: send [] to remove every Cut'],
      [{ cuts: [], name: 'Brisket' }, 'name is not a targets field'],
      [{ targetTemps: {} }, 'targetTemps is not a targets field'],
    ])('refuses the body %j with 400', async (body, message) => {
      const h = new Harness();
      h.seed();

      const response = await h.putRaw(body);

      expect(response.status).toBe(400);
      expect(bodyOf(response)['message']).toBe(message);
      expect(h.container.reads).toEqual([]);
    });

    it('accepts both ends of the range', async () => {
      const h = new Harness();
      h.seed();

      const response = await h.put({ grill: 1000, probe4: 0 });

      expect(response.status).toBe(200);
      expect(targetsOf(h.stored())).toEqual({ grill: 1000, probe4: 0 });
    });
  });

  describe('refusals', () => {
    it('refuses a cook that is not running with 409 COOK_NOT_ACTIVE and writes nothing', async () => {
      const h = new Harness();
      h.seed({ status: 'completed', endTime: at(100) });

      const response = await h.put({ probe1: 165 });

      expect(response.status).toBe(409);
      expect(bodyOf(response)['error']).toBe('COOK_NOT_ACTIVE');
      expect(h.container.replaces).toEqual([]);
      expect(targetsOf(h.stored())).toEqual({ grill: 225, probe1: 203 });
    });

    it('refuses a cook stopped between the read and the write with 409', async () => {
      const h = new Harness();
      h.seed();
      let stopped = false;
      h.container.beforeReplace = () => {
        if (stopped) return;
        stopped = true;
        h.container.seed({ ...h.stored(), status: 'completed', endTime: at(9) } as never);
      };

      const response = await h.put({ probe1: 165 });

      expect(response.status).toBe(409);
      expect(bodyOf(response)['error']).toBe('COOK_NOT_ACTIVE');
      expect(targetsOf(h.stored())).toEqual({ grill: 225, probe1: 203 });
    });

    it('answers 404 for a cook of another user, which lives in another partition', async () => {
      const h = new Harness();
      h.seed();

      const response = await h.put({ probe1: 165 }, { principal: encodedPrincipal(OTHER_OID) });

      expect(response.status).toBe(404);
      expect(bodyOf(response)['error']).toBe('NOT_FOUND');
      expect(h.container.replaces).toEqual([]);
    });

    it('answers 404 for a cook that does not exist', async () => {
      const h = new Harness();

      const response = await h.put({ probe1: 165 });

      expect(response.status).toBe(404);
    });

    it.each(['foreign', 'unknown'] as const)(
      'refuses a cook whose device is %s with 403 DEVICE_NOT_OWNED and writes nothing',
      async status => {
        const h = new Harness();
        h.seed();
        h.ownership = status;

        const response = await h.put({ probe1: 165 });

        expect(response.status).toBe(403);
        expect(bodyOf(response)['error']).toBe('DEVICE_NOT_OWNED');
        expect(h.ownershipReads).toEqual([{ userId: USER_ID, deviceId: DEVICE }]);
        expect(h.container.replaces).toEqual([]);
      }
    );

    it('answers 401 without a principal and reads nothing', async () => {
      const h = new Harness();
      h.seed();

      const response = await h.put({ probe1: 165 }, { principal: null });

      expect(response.status).toBe(401);
      expect(h.container.reads).toEqual([]);
    });

    it('answers a sanitized 500 when Cosmos fails', async () => {
      const h = new Harness();
      h.seed();
      h.container.beforeReplace = () => {
        throw Object.assign(new Error('https://mgv2-secret-account.documents.azure.com/ down'), {
          code: 503,
        });
      };

      const response = await h.put({ probe1: 165 });

      expect(response.status).toBe(500);
      expect(JSON.stringify(response.jsonBody)).not.toContain('secret');
      expect(bodyOf(response)['error']).toBe('INTERNAL_SERVER_ERROR');
    });
  });

  it('keeps the change when the target rule writes the cook between its read and its write', async () => {
    const h = new Harness();
    h.seed({ targetsReached: { grill: { reachedAt: at(2) } } });
    let raced = false;
    h.container.beforeReplace = () => {
      if (raced) return;
      raced = true;
      h.container.seed({ ...h.stored(), targetsPending: { probe1: at(3) } } as never);
    };

    const response = await h.put({ grill: 225, probe1: 165 });

    expect(response.status).toBe(200);
    expect(targetsOf(h.stored())).toEqual({ grill: 225, probe1: 165 });
    // Re-read after the 412: probe1's pending goes.
    expect(h.stored()['targetsPending']).toBeUndefined();
  });
});

describe('PUT /cooks/{cookId}/targets: Smoker Target history and Smoker Ready (#368)', () => {
  it('keeps the history: each new Smoker Target is added with when it was set', async () => {
    const h = new Harness();
    h.seed();

    h.now = new Date(at(10));
    await h.put({ grill: 250, probe1: 203 });
    h.now = new Date(at(20));
    await h.put({ grill: 275, probe1: 203 });
    // Saving the current value again adds nothing.
    h.now = new Date(at(30));
    await h.put({ grill: 275, probe1: 203 });

    expect(h.stored()['smokerTargets']).toEqual([
      { temperature: 225, setAt: at(0) },
      { temperature: 250, setAt: at(10) },
      { temperature: 275, setAt: at(20) },
    ]);
    expect(h.stored()['targetTemps']).toEqual({ grill: 275 });
    // #369: the history, range and Smoker Ready are returned on the Cook.
    const returned = bodyOf(await h.put({ grill: 275, probe1: 203 }));
    expect(returned['smokerTarget']).toBe(275);
    expect(returned['smokerTargets']).toEqual(h.stored()['smokerTargets']);
    expect(returned['smokerReady']).toEqual({ state: 'pending' });
    expect(returned['smokerRange']).toBe(25);
    expect(returned).not.toHaveProperty('smokerReadyStored');
  });

  it('is Ready once per Smoker Target, and pending again after a change', async () => {
    const h = new Harness();
    await h.pushTokens.register(USER_ID, phoneToken(1));
    h.seed({ targetTemps: { grill: 225 } });

    await h.readings({ n: 1, smokerTemp: 230 }, { n: 2, smokerTemp: 231 });
    expect(h.stored()['smokerReady']).toEqual({ state: 'ready', readyAt: at(2), temperature: 231 });
    // Out of the range and back: still ready, no second Notification.
    await h.readings({ n: 3, smokerTemp: 150 }, { n: 4, smokerTemp: 230 }, { n: 5, smokerTemp: 231 });
    expect(h.apple.titles()).toEqual(['Weekend Brisket: Smoker ready at 231 °F']);

    // The Owner raises the Smoker Target: pending again while it warms up.
    await h.put({ grill: 275 });
    expect(h.stored()['smokerReady']).toEqual({ state: 'pending' });
    await h.readings({ n: 6, smokerTemp: 240 }, { n: 7, smokerTemp: 245 });
    expect(h.stored()['smokerReady']).toEqual({ state: 'pending' });

    await h.readings({ n: 8, smokerTemp: 255 }, { n: 9, smokerTemp: 262 });
    expect(h.stored()['smokerReady']).toEqual({ state: 'ready', readyAt: at(9), temperature: 262 });
    expect(h.apple.titles()).toEqual([
      'Weekend Brisket: Smoker ready at 231 °F',
      'Weekend Brisket: Smoker ready at 262 °F',
    ]);
    expect(h.stored()['smokerReadyAlerted']).toBe(at(9));
  });

  it('does not run the rule while the Smoker Target is cleared, and keeps the history', async () => {
    const h = new Harness();
    h.seed({ targetTemps: { grill: 225 } });

    await h.put({});
    await h.readings({ n: 1, smokerTemp: 225 }, { n: 2, smokerTemp: 225 });

    expect(h.stored()['smokerReady']).toEqual({ state: 'pending' });
    expect(h.stored()['smokerTargets']).toEqual([{ temperature: 225, setAt: at(0) }]);
    expect(bodyOf(await h.put({}))['smokerTarget']).toBeUndefined();
  });

  it('adds the last value again when it is set after a clear, and makes Smoker Ready pending', async () => {
    const h = new Harness();
    await h.pushTokens.register(USER_ID, phoneToken(1));
    h.seed({ targetTemps: { grill: 225 } });
    await h.readings({ n: 1, smokerTemp: 230 }, { n: 2, smokerTemp: 231 });

    await h.put({});
    h.now = new Date(at(10));
    await h.put({ grill: 225 });

    expect(h.stored()['smokerTargets']).toEqual([
      { temperature: 225, setAt: at(0) },
      { temperature: 225, setAt: at(10) },
    ]);
    expect(h.stored()['smokerReady']).toEqual({ state: 'pending' });
    await h.readings({ n: 11, smokerTemp: 226 }, { n: 12, smokerTemp: 227 });
    expect(h.apple.titles()).toEqual([
      'Weekend Brisket: Smoker ready at 231 °F',
      'Weekend Brisket: Smoker ready at 227 °F',
    ]);
  });

  it('never counts a late Reading from while the Smoker Target was cleared', async () => {
    const h = new Harness();
    h.seed({ targetTemps: { grill: 225 } });

    await h.put({});
    await h.readings({ n: 3, smokerTemp: 100 });
    h.now = new Date(at(4));
    await h.put({ grill: 225 });
    // Readings 1 and 2, from before the newest one seen, arrive late.
    await h.readings({ n: 1, smokerTemp: 225 }, { n: 2, smokerTemp: 225 });

    expect(h.stored()['smokerReady']).toEqual({ state: 'pending' });
  });

  it('carries #237\'s smoker reach of a cook stored before #368, so it is not notified twice', async () => {
    const h = new Harness();
    await h.pushTokens.register(USER_ID, phoneToken(1));
    h.seed({
      targetTemps: { grill: 225 },
      targetsReached: { grill: { reachedAt: at(2) } },
      targetsAlerted: { grill: at(2) },
    });

    await h.readings({ n: 3, smokerTemp: 226 }, { n: 4, smokerTemp: 227 });

    expect(h.apple.titles()).toEqual([]);
    expect(h.stored()['smokerReady']).toEqual({ state: 'ready', readyAt: at(2), temperature: 225 });
    expect(h.stored()['smokerReadyAlerted']).toBe(at(2));
    expect(h.stored()['targetsAlerted']).toBeUndefined();

    // A change drops #237's keys on this write too, and the new target is notified.
    await h.put({ grill: 250 });
    await h.readings({ n: 5, smokerTemp: 251 }, { n: 6, smokerTemp: 252 });
    expect(h.apple.titles()).toEqual(['Weekend Brisket: Smoker ready at 252 °F']);
  });

  it('drops #237\'s targetsAlerted with a change of the targets', async () => {
    const h = new Harness();
    h.seed({ targetTemps: { grill: 225 }, targetsAlerted: { grill: at(2) } });

    await h.put({ grill: 250 });

    expect(h.stored()['targetsAlerted']).toBeUndefined();
    expect(h.stored()['smokerReadyAlerted']).toBe(at(2));
  });
});
