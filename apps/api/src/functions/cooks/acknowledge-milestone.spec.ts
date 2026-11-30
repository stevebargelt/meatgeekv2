/**
 * POST /cooks/{cookId}/milestones/{milestoneId}/acknowledge (#294, #362), with
 * NO Azure and NO credentials: the handler runs over the REAL CooksRepository
 * on the in-memory cooks container and reads real X-MS-CLIENT-PRINCIPAL
 * headers. The clock is injected; nothing reads the wall clock.
 */
import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';
import type { Cook, Cut } from '@meatgeekv2/api-interfaces';

import { principalFromRequest } from '../../shared/auth/principal';
import { CooksRepository } from '../../shared/cosmos/cooks-repository';
import type { DeviceOwnership } from '../../shared/cosmos/devices-repository';
import { FakeCooksContainer } from '../../shared/cosmos/fake-cooks-container.testing';
import {
  acknowledgeMilestoneHandler,
  type AcknowledgeMilestoneDeps,
} from './acknowledge-milestone';

const TID = 'tid-bbbb-2222';
const OID = 'oid-aaaa-1111';
const USER_ID = `${TID}:${OID}`;
const COOK_ID = '3f4a5b6c-7d8e-4f9a-8b1c-2d3e4f5a6b7c';
const DEVICE = 'smoker-1';
const REACHED_AT = '2026-11-27T18:00:10.000Z';
const NOW = '2026-11-27T18:05:00.000Z';

function encodedPrincipal(oid: string): string {
  const payload = {
    claims: [
      { typ: 'http://schemas.microsoft.com/identity/claims/objectidentifier', val: oid },
      { typ: 'http://schemas.microsoft.com/identity/claims/tenantid', val: TID },
    ],
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function request(milestoneId: string, principal: string | null = encodedPrincipal(OID)) {
  const headers = new Map<string, string>();
  if (principal !== null) headers.set('x-ms-client-principal', principal);
  return {
    headers: { get: (k: string) => headers.get(k.toLowerCase()) ?? null },
    params: { cookId: COOK_ID, milestoneId },
  } as unknown as HttpRequest;
}

function context(): InvocationContext {
  const noop = () => undefined;
  return { invocationId: 'inv-362', log: noop, warn: noop, error: noop } as unknown as InvocationContext;
}

const CUTS: Cut[] = [
  {
    id: 'cut-1',
    name: 'Brisket',
    meatType: 'brisket',
    foodPort: 1,
    milestones: [
      {
        id: 'wrap',
        temperature: 165,
        action: 'Wrap',
        smokerTarget: 250,
        state: 'reached',
        reachedAt: REACHED_AT,
      },
      { id: 'pull', temperature: 203, action: 'Pull', state: 'pending' },
    ],
  },
];

class Harness {
  readonly container = new FakeCooksContainer();
  readonly repository = new CooksRepository(this.container.asContainer());
  ownership: DeviceOwnership['status'] = 'owned';
  readonly deps: AcknowledgeMilestoneDeps = {
    resolvePrincipal: principalFromRequest,
    getRepository: () => this.repository,
    getDeviceOwnership: async () =>
      ({ status: this.ownership, requestCharge: 1 }) as DeviceOwnership,
    now: () => new Date(NOW),
  };

  seed(overrides: Record<string, unknown> = {}): void {
    this.container.seed({
      id: COOK_ID,
      userId: USER_ID,
      deviceId: DEVICE,
      name: 'Weekend Brisket',
      status: 'active',
      startTime: '2026-11-27T17:00:00.000Z',
      targetTemps: { grill: 225 },
      cuts: CUTS,
      ...overrides,
    });
  }

  ack(milestoneId: string, principal?: string | null): Promise<HttpResponseInit> {
    return acknowledgeMilestoneHandler(request(milestoneId, principal), context(), this.deps);
  }

  stored(): Record<string, unknown> {
    return this.container.peek(USER_ID, COOK_ID);
  }
}

describe('POST /cooks/{cookId}/milestones/{milestoneId}/acknowledge', () => {
  it('acknowledges a reached Milestone and applies its Smoker Target', async () => {
    const h = new Harness();
    h.seed();

    const response = await h.ack('wrap');

    expect(response.status).toBe(200);
    const cook = response.jsonBody as Cook;
    expect(cook.smokerTarget).toBe(250);
    expect(cook.cuts?.[0].milestones[0]).toMatchObject({
      id: 'wrap',
      state: 'acknowledged',
      acknowledgedAt: NOW,
      reachedAt: REACHED_AT,
    });
    expect(cook.cuts?.[0].milestones[1].state).toBe('pending');
    expect(h.stored()['targetTemps']).toEqual({ grill: 250 });
  });

  it('adds the Milestone\'s Smoker Target to the history and makes Smoker Ready pending (#368)', async () => {
    const h = new Harness();
    h.seed({
      smokerTargets: [{ temperature: 225, setAt: '2026-11-27T17:00:00.000Z' }],
      smokerRange: 15,
      smokerReady: { state: 'ready', readyAt: '2026-11-27T17:30:00.000Z', temperature: 226 },
    });

    await h.ack('wrap');

    expect(h.stored()['smokerTargets']).toEqual([
      { temperature: 225, setAt: '2026-11-27T17:00:00.000Z' },
      { temperature: 250, setAt: NOW },
    ]);
    expect(h.stored()['smokerReady']).toEqual({ state: 'pending' });
    expect(h.stored()['smokerRange']).toBe(15);
  });

  it('starts the history of a cook stored before #368 from its Smoker Target at start', async () => {
    const h = new Harness();
    h.seed();

    await h.ack('wrap');

    expect(h.stored()['smokerTargets']).toEqual([
      { temperature: 225, setAt: '2026-11-27T17:00:00.000Z' },
      { temperature: 250, setAt: NOW },
    ]);
    expect(h.stored()['smokerRange']).toBe(25);
  });

  it('leaves the history and Smoker Ready alone when the Milestone carries none (#368)', async () => {
    const h = new Harness();
    const ready = { state: 'ready', readyAt: '2026-11-27T17:30:00.000Z', temperature: 226 };
    h.seed({
      cuts: [{ ...CUTS[0], milestones: [{ ...CUTS[0].milestones[0], smokerTarget: undefined }] }],
      smokerTargets: [{ temperature: 225, setAt: '2026-11-27T17:00:00.000Z' }],
      smokerReady: ready,
    });

    await h.ack('wrap');

    expect(h.stored()['smokerTargets']).toEqual([
      { temperature: 225, setAt: '2026-11-27T17:00:00.000Z' },
    ]);
    expect(h.stored()['smokerReady']).toEqual(ready);
  });

  it('keeps the Smoker Target when the Milestone carries none', async () => {
    const h = new Harness();
    h.seed({
      cuts: [
        {
          ...CUTS[0],
          milestones: [{ ...CUTS[0].milestones[0], smokerTarget: undefined }],
        },
      ],
    });

    const response = await h.ack('wrap');

    expect(response.status).toBe(200);
    expect((response.jsonBody as Cook).smokerTarget).toBe(225);
  });

  it('answers 200 and writes nothing for a pending or already acknowledged Milestone', async () => {
    const h = new Harness();
    h.seed();
    const before = JSON.stringify(h.stored());

    const pending = await h.ack('pull');

    expect(pending.status).toBe(200);
    expect(JSON.stringify(h.stored())).toBe(before);
    await h.ack('wrap');
    const again = await h.ack('wrap');
    expect(again.status).toBe(200);
    expect((again.jsonBody as Cook).cuts?.[0].milestones[0].acknowledgedAt).toBe(NOW);
  });

  it('is 404 for a Milestone the cook does not have', async () => {
    const h = new Harness();
    h.seed();

    const response = await h.ack('nope');

    expect(response.status).toBe(404);
    expect((response.jsonBody as { error: string }).error).toBe('NOT_FOUND');
  });

  it('is 404 for a cook that is not there', async () => {
    const h = new Harness();

    expect((await h.ack('wrap')).status).toBe(404);
  });

  it('is 409 COOK_NOT_ACTIVE on a stopped cook, and writes nothing', async () => {
    const h = new Harness();
    h.seed({ status: 'completed', endTime: NOW });

    const response = await h.ack('wrap');

    expect(response.status).toBe(409);
    expect((response.jsonBody as { error: string }).error).toBe('COOK_NOT_ACTIVE');
    expect(h.stored()['targetTemps']).toEqual({ grill: 225 });
  });

  it('is 403 DEVICE_NOT_OWNED when the device is not the caller’s', async () => {
    const h = new Harness();
    h.seed();
    h.ownership = 'notOwned' as DeviceOwnership['status'];

    const response = await h.ack('wrap');

    expect(response.status).toBe(403);
    expect(h.stored()['targetTemps']).toEqual({ grill: 225 });
  });

  it('is 401 without a principal, before any read', async () => {
    const h = new Harness();
    h.seed();

    const response = await h.ack('wrap', null);

    expect(response.status).toBe(401);
  });

  it('is 400 for a blank milestone id', async () => {
    const h = new Harness();
    h.seed();

    expect((await h.ack('  ')).status).toBe(400);
  });
});
