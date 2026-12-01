/**
 * POST /cooks/{cookId}/alarms/{alarmId}/acknowledge (#296), with NO Azure and
 * NO credentials: the handler runs over the REAL CooksRepository on the
 * in-memory cooks container and reads real X-MS-CLIENT-PRINCIPAL headers. The
 * clock is injected; nothing reads the wall clock.
 */
import type { HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';
import type { Alarm, Cook } from '@meatgeekv2/api-interfaces';

import { principalFromRequest } from '../../shared/auth/principal';
import { CooksRepository } from '../../shared/cosmos/cooks-repository';
import type { DeviceOwnership } from '../../shared/cosmos/devices-repository';
import { FakeCooksContainer } from '../../shared/cosmos/fake-cooks-container.testing';
import { acknowledgeAlarmHandler, type AcknowledgeAlarmDeps } from './acknowledge-alarm';
import { dueAlarmNotifications } from './alarm-rule';
import { alarmStateOf } from './cook-alarms';

const TID = 'tid-bbbb-2222';
const OID = 'oid-aaaa-1111';
const USER_ID = `${TID}:${OID}`;
const COOK_ID = '3f4a5b6c-7d8e-4f9a-8b1c-2d3e4f5a6b7c';
const RAISED_AT = '2026-12-01T18:00:00.000Z';
const ALARM_ID = `smokerOutOfRange:${RAISED_AT}`;
const NOW = '2026-12-01T18:01:00.000Z';

function encodedPrincipal(oid: string): string {
  const payload = {
    claims: [
      { typ: 'http://schemas.microsoft.com/identity/claims/objectidentifier', val: oid },
      { typ: 'http://schemas.microsoft.com/identity/claims/tenantid', val: TID },
    ],
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function request(alarmId: string, principal: string | null = encodedPrincipal(OID)) {
  const headers = new Map<string, string>();
  if (principal !== null) headers.set('x-ms-client-principal', principal);
  return {
    headers: { get: (k: string) => headers.get(k.toLowerCase()) ?? null },
    params: { cookId: COOK_ID, alarmId },
  } as unknown as HttpRequest;
}

function context(): InvocationContext {
  const noop = () => undefined;
  return { invocationId: 'inv-296', log: noop, warn: noop, error: noop } as unknown as InvocationContext;
}

const OPEN: Alarm = { id: ALARM_ID, kind: 'smokerOutOfRange', raisedAt: RAISED_AT, temperature: 300 };

class Harness {
  readonly container = new FakeCooksContainer();
  readonly repository = new CooksRepository(this.container.asContainer());
  ownership: DeviceOwnership['status'] = 'owned';
  readonly deps: AcknowledgeAlarmDeps = {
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
      deviceId: 'smoker-1',
      name: 'Weekend Brisket',
      status: 'active',
      startTime: '2026-12-01T17:00:00.000Z',
      targetTemps: { grill: 225 },
      alarms: [OPEN],
      alarmsStored: { notifiedAt: { [ALARM_ID]: RAISED_AT } },
      ...overrides,
    });
  }

  ack(alarmId: string, principal?: string | null): Promise<HttpResponseInit> {
    return acknowledgeAlarmHandler(request(alarmId, principal), context(), this.deps);
  }

  stored(): Record<string, unknown> {
    return this.container.peek(USER_ID, COOK_ID);
  }
}

describe('POST /cooks/{cookId}/alarms/{alarmId}/acknowledge', () => {
  it('acknowledges an open Alarm at the server clock and returns it on the cook', async () => {
    const h = new Harness();
    h.seed();

    const response = await h.ack(ALARM_ID);

    expect(response.status).toBe(200);
    const cook = response.jsonBody as Cook;
    expect(cook.alarms).toEqual([{ ...OPEN, acknowledgedAt: NOW }]);
    expect(cook).not.toHaveProperty('alarmsStored');
  });

  it('stops the repeats: an acknowledged Alarm is never due again', async () => {
    const h = new Harness();
    h.seed();

    await h.ack(ALARM_ID);

    const cook = h.stored() as never;
    expect(dueAlarmNotifications(alarmStateOf(cook), new Date('2026-12-01T19:00:00.000Z'))).toEqual(
      []
    );
  });

  it('answers 200 and writes nothing for an Alarm already acknowledged or cleared', async () => {
    const h = new Harness();
    h.seed({ alarms: [{ ...OPEN, clearedAt: RAISED_AT }] });
    const before = JSON.stringify(h.stored());

    const cleared = await h.ack(ALARM_ID);

    expect(cleared.status).toBe(200);
    expect(JSON.stringify(h.stored())).toBe(before);
  });

  it('is 404 for an Alarm the cook does not have, and for a cook not in the caller partition', async () => {
    const h = new Harness();
    h.seed();

    expect((await h.ack('smokerOutOfRange:nope')).status).toBe(404);
    expect((await h.ack(ALARM_ID, encodedPrincipal('someone-else'))).status).toBe(404);
  });

  it('is 409 COOK_NOT_ACTIVE on a stopped cook', async () => {
    const h = new Harness();
    h.seed({ status: 'completed' });

    const response = await h.ack(ALARM_ID);

    expect(response.status).toBe(409);
    expect((response.jsonBody as { error: string }).error).toBe('COOK_NOT_ACTIVE');
  });

  it('is 403 when the device is not the caller\'s, and writes nothing', async () => {
    const h = new Harness();
    h.seed();
    h.ownership = 'foreign';
    const before = JSON.stringify(h.stored());

    expect((await h.ack(ALARM_ID)).status).toBe(403);
    expect(JSON.stringify(h.stored())).toBe(before);
  });

  it('is 400 for a blank alarm id and 401 without a principal', async () => {
    const h = new Harness();
    h.seed();

    expect((await h.ack('  ')).status).toBe(400);
    expect((await h.ack(ALARM_ID, null)).status).toBe(401);
  });
});
