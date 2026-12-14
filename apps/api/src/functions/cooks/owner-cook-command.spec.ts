/**
 * #950 — the sequence every Owner command on an Active Cook runs, tested once:
 * 401 and 400 before any Cosmos call, 404 the same for a missing Cook and
 * another user's, 409 COOK_NOT_ACTIVE, 403 DEVICE_NOT_OWNED, the request charge
 * on every answer, `cook_changed` only on a change, and each command's declared
 * outcome mapping. It runs over the REAL CooksRepository on the in-memory cooks
 * container with real X-MS-CLIENT-PRINCIPAL headers; the clock is injected.
 */
import {
  HttpRequest,
  HttpResponse,
  InvocationContext,
  type HttpResponseInit,
} from '@azure/functions';
import type { Alarm, Cook } from '@meatgeekv2/api-interfaces';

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
  buildCookEnvelope,
  COOK_CHANGED,
  COOK_STOPPED,
  signalROutput,
  type SignalROutputMessage,
} from '../signalr/envelope';
import { storedCookRules } from './active-cook/active-cook';
import {
  notFoundRefusal,
  runOwnerCookAction,
  runOwnerCookCommand,
  type CommandApplied,
  type OwnerCookCommand,
  type OwnerCookCommandDeps,
} from './owner-cook-command';

const TID = 'tid-bbbb-2222';
const OID = 'oid-aaaa-1111';
const USER_ID = `${TID}:${OID}`;
const COOK_ID = '3f4a5b6c-7d8e-4f9a-8b1c-2d3e4f5a6b7c';
const RAISED_AT = '2026-12-01T18:00:00.000Z';
const ALARM_ID = `smokerOutOfRange:${RAISED_AT}`;
const NOW = '2026-12-01T18:01:00.000Z';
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

function requestFor(
  params: Record<string, string | undefined>,
  principal: string | null = encodedPrincipal(OID)
): HttpRequest {
  const bound: Record<string, string> = {};
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) bound[name] = value;
  }
  return new HttpRequest({
    method: 'POST',
    url: `http://localhost:7071/api/cooks/${COOK_ID}/command`,
    headers: principal === null ? {} : { 'x-ms-client-principal': principal },
    params: bound,
  });
}

const charge = (response: HttpResponseInit) =>
  new HttpResponse(response).headers.get(REQUEST_CHARGE_HEADER);

/** A command like the Alarm acknowledge, its 404 message its own. */
const ACKNOWLEDGE: OwnerCookCommand<string> = {
  operation: 'testAcknowledge',
  validate: request => {
    const alarmId = request.params['alarmId'];
    return alarmId ? { ok: true, value: alarmId } : { ok: false, message: 'alarmId is required' };
  },
  event: (alarmId, at) => ({ kind: 'alarmAcknowledged', alarmId, at }),
  notActiveMessage: 'Only on a running cook',
  unknownTarget: { status: 404, message: 'Thing not found' },
  failedMessage: 'Failed to acknowledge the thing',
};

const OPEN: Alarm = {
  id: ALARM_ID,
  kind: 'smokerOutOfRange',
  raisedAt: RAISED_AT,
  temperature: 300,
};

class Harness {
  readonly logs: string[] = [];
  readonly errors: string[] = [];
  readonly container = new FakeCooksContainer();
  readonly repository = new CooksRepository(this.container.asContainer(), storedCookRules);
  ownership: DeviceOwnership['status'] = 'owned';
  ownershipReads = 0;
  readonly deps: OwnerCookCommandDeps = {
    resolvePrincipal: principalFromRequest,
    getRepository: () => this.repository,
    getDeviceOwnership: async (userId, deviceId): Promise<DeviceOwnership> => {
      this.ownershipReads += 1;
      return this.ownership === 'owned'
        ? {
            status: 'owned',
            device: { id: deviceId, userId, name: 'Smoker', model: 'pi', isActive: true },
            requestCharge: OWNERSHIP_CHARGE,
          }
        : { status: this.ownership, requestCharge: OWNERSHIP_CHARGE };
    },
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

  context(): InvocationContext {
    const context = new InvocationContext({
      invocationId: 'inv-950',
      logHandler: (level, ...args) => {
        const line = args.map(String).join(' ');
        if (level === 'error') this.errors.push(line);
        else this.logs.push(line);
      },
    });
    this.contexts.push(context);
    return context;
  }

  private readonly contexts: InvocationContext[] = [];

  /** What each run set on its SignalR output (undefined: nothing). */
  outputs(): unknown[] {
    return this.contexts.map(context => context.extraOutputs.get(signalROutput));
  }

  run(
    params: Record<string, string | undefined> = { cookId: COOK_ID, alarmId: ALARM_ID },
    principal?: string | null,
    command: OwnerCookCommand<string> = ACKNOWLEDGE
  ): Promise<HttpResponseInit> {
    return runOwnerCookCommand(command, requestFor(params, principal), this.context(), this.deps);
  }

  cosmosCalls(): number {
    return this.container.reads.length + this.ownershipReads;
  }

  stored(): string {
    return JSON.stringify(this.container.peek(USER_ID, COOK_ID));
  }
}

describe('runOwnerCookCommand (#950)', () => {
  it('is 401 without a principal, with no Cosmos call', async () => {
    const h = new Harness();
    h.seed();

    const response = await h.run(undefined, null);

    expect(response.status).toBe(401);
    expect(charge(response)).toBeNull();
    expect(h.cosmosCalls()).toBe(0);
    expect(h.outputs()).toEqual([undefined]);
  });

  it.each([
    ['a missing cook id', { alarmId: ALARM_ID }, 'Missing required path parameter: cookId'],
    [
      'a blank cook id',
      { cookId: '  ', alarmId: ALARM_ID },
      'Missing required path parameter: cookId',
    ],
    ["the command's own validation", { cookId: COOK_ID }, 'alarmId is required'],
  ])('is 400 for %s, with no Cosmos call and no charge', async (_name, params, message) => {
    const h = new Harness();
    h.seed();

    const response = await h.run(params);

    expect(response.status).toBe(400);
    expect(response.jsonBody).toEqual({ error: 'VALIDATION_ERROR', message, requestId: 'inv-950' });
    expect(charge(response)).toBeNull();
    expect(h.cosmosCalls()).toBe(0);
  });

  it("is the same 404 for a Cook that does not exist and another user's, with the read's charge", async () => {
    const missing = new Harness();
    const foreign = new Harness();
    foreign.seed();

    const a = await missing.run();
    const b = await foreign.run(undefined, encodedPrincipal('someone-else'));

    for (const response of [a, b]) {
      expect(response.status).toBe(404);
      expect(response.jsonBody).toEqual({
        error: 'NOT_FOUND',
        message: 'Cook not found',
        requestId: 'inv-950',
      });
      expect(charge(response)).toBe(String(COOKS_READ_CHARGE));
    }
    expect(foreign.ownershipReads).toBe(0);
  });

  it("is 409 COOK_NOT_ACTIVE with the command's message on a Cook not running, before reading the Device", async () => {
    const h = new Harness();
    h.seed({ status: 'completed' });

    const response = await h.run();

    expect(response.status).toBe(409);
    expect(response.jsonBody).toEqual({
      error: 'COOK_NOT_ACTIVE',
      message: 'Only on a running cook',
      requestId: 'inv-950',
    });
    expect(charge(response)).toBe(String(COOKS_READ_CHARGE));
    expect(h.ownershipReads).toBe(0);
    expect(h.outputs()).toEqual([undefined]);
  });

  it.each(['foreign', 'unknown'] as const)(
    'is 403 DEVICE_NOT_OWNED for a Device that is %s, and writes nothing',
    async ownership => {
      const h = new Harness();
      h.seed();
      h.ownership = ownership;
      const before = h.stored();

      const response = await h.run();

      expect(response.status).toBe(403);
      expect(response.jsonBody).toMatchObject({ error: 'DEVICE_NOT_OWNED', requestId: 'inv-950' });
      expect(charge(response)).toBe(String(COOKS_READ_CHARGE + OWNERSHIP_CHARGE));
      expect(h.stored()).toBe(before);
      expect(h.outputs()).toEqual([undefined]);
    }
  );

  it('applies the event at the injected clock, answers 200 with the Cook, sums every charge and sends cook_changed', async () => {
    const h = new Harness();
    h.seed();

    const response = await h.run();

    expect(response.status).toBe(200);
    expect(response.jsonBody).toMatchObject({ alarms: [{ ...OPEN, acknowledgedAt: NOW }] });
    const spent = COOKS_READ_CHARGE + OWNERSHIP_CHARGE + COOKS_READ_CHARGE + COOKS_WRITE_CHARGE;
    expect(charge(response)).toBe(String(spent));
    expect(h.outputs()).toEqual([
      [expect.objectContaining({ target: COOK_CHANGED, userId: USER_ID })],
    ]);
    expect(h.logs).toEqual([`testAcknowledge outcome=updated requestCharge=${spent}`]);
  });

  it('sends no cook_changed for a command that changes nothing', async () => {
    const h = new Harness();
    h.seed({ alarms: [{ ...OPEN, acknowledgedAt: RAISED_AT }] });

    const response = await h.run();

    expect(response.status).toBe(200);
    expect(h.outputs()).toEqual([[]]);
  });

  it('answers an unknown target as the command declares: a 404 with its message', async () => {
    const h = new Harness();
    h.seed();

    const response = await h.run({ cookId: COOK_ID, alarmId: 'smokerOutOfRange:nope' });

    expect(response.status).toBe(404);
    expect(response.jsonBody).toEqual({
      error: 'NOT_FOUND',
      message: 'Thing not found',
      requestId: 'inv-950',
    });
    expect(charge(response)).toBe(String(COOKS_READ_CHARGE + OWNERSHIP_CHARGE + COOKS_READ_CHARGE));
    expect(h.outputs()).toEqual([undefined]);
  });

  it('answers an unknown target as the command declares: the 409 not-active answer', async () => {
    const h = new Harness();
    h.seed();

    const response = await h.run({ cookId: COOK_ID, alarmId: 'smokerOutOfRange:nope' }, undefined, {
      ...ACKNOWLEDGE,
      unknownTarget: 'notActive',
    });

    expect(response.status).toBe(409);
    expect(response.jsonBody).toMatchObject({
      error: 'COOK_NOT_ACTIVE',
      message: 'Only on a running cook',
    });
  });

  it('is 409 when the Cook stops between the read and the write', async () => {
    const h = new Harness();
    h.seed();
    const deps: OwnerCookCommandDeps = {
      ...h.deps,
      getDeviceOwnership: async (...args) => {
        const owned = await h.deps.getDeviceOwnership(...args);
        h.seed({ status: 'completed' });
        return owned;
      },
    };

    const response = await runOwnerCookCommand(
      ACKNOWLEDGE,
      requestFor({ cookId: COOK_ID, alarmId: ALARM_ID }),
      h.context(),
      deps
    );

    expect(response.status).toBe(409);
    expect(response.jsonBody).toMatchObject({ error: 'COOK_NOT_ACTIVE' });
    expect(h.outputs()).toEqual([undefined]);
  });

  it("is 500 with the command's fixed message and the charge spent so far, logging no detail", async () => {
    const h = new Harness();
    h.seed();
    h.container.beforeReplace = () => {
      throw new Error('cosmos unavailable: secret detail');
    };

    const response = await h.run();

    expect(response.status).toBe(500);
    expect(response.jsonBody).toEqual({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to acknowledge the thing',
      requestId: 'inv-950',
    });
    // The Cook and Device reads; the failed write reports no charge of its own.
    expect(charge(response)).toBe(String(COOKS_READ_CHARGE + OWNERSHIP_CHARGE));
    expect(h.errors).toEqual(['testAcknowledge failed: cosmos_update_failed']);
    expect(h.outputs()).toEqual([undefined]);
  });
});

describe('runOwnerCookAction (#950): a command with its own write, as stop', () => {
  const STOP_LIKE_CHARGE = 3;
  const AFTER_CHARGE = 2;

  /** A command declaring no 409 whose write answers `applied`. */
  function action(applied: (cook: string) => CommandApplied) {
    const calls: string[] = [];
    return {
      calls,
      run: (h: Harness, principal?: string | null) =>
        runOwnerCookAction(
          {
            operation: 'testStop',
            validate: () => ({ ok: true, value: undefined }),
            notActiveMessage: null,
            failedMessage: 'Failed to test-stop',
            failureClass: 'cosmos_test_failed',
            apply: async ({ cookId, input }) => {
              calls.push(`${cookId}:${String(input)}`);
              return applied(cookId);
            },
          },
          requestFor({ cookId: COOK_ID }, principal),
          h.context(),
          h.deps
        ),
    };
  }

  const completed: Cook = {
    id: COOK_ID,
    userId: USER_ID,
    deviceId: 'smoker-1',
    name: 'Weekend Brisket',
    status: 'completed',
    startTime: '2026-12-01T17:00:00.000Z',
    endTime: NOW,
  };
  const message: SignalROutputMessage = {
    target: COOK_STOPPED,
    userId: USER_ID,
    arguments: [buildCookEnvelope(COOK_STOPPED, completed, 'corr-950')],
  };

  it('runs on a Cook that is not running when its 409 message is null', async () => {
    const h = new Harness();
    h.seed({ status: 'completed' });
    const stop = action(() => ({ outcome: 'alreadyCompleted', requestCharge: 0, cook: completed }));

    const response = await stop.run(h);

    expect(response.status).toBe(200);
    expect(response.jsonBody).toBe(completed);
    expect(stop.calls).toEqual([`${COOK_ID}:undefined`]);
    expect(h.outputs()).toEqual([undefined]);
    expect(h.logs).toEqual([
      `testStop outcome=alreadyCompleted requestCharge=${COOKS_READ_CHARGE + OWNERSHIP_CHARGE}`,
    ]);
  });

  it('still runs the checks before the write: 401, 404 and 403 never reach it', async () => {
    const stop = action(() => ({ outcome: 'stopped', requestCharge: 0, cook: completed }));
    const unauthenticated = new Harness();
    unauthenticated.seed();
    const missing = new Harness();
    const foreign = new Harness();
    foreign.seed();
    foreign.ownership = 'foreign';

    const statuses = [
      (await stop.run(unauthenticated, null)).status,
      (await stop.run(missing)).status,
      (await stop.run(foreign)).status,
    ];

    expect(statuses).toEqual([401, 404, 403]);
    expect(stop.calls).toEqual([]);
  });

  it("answers the write's refusal with every charge, and sends nothing", async () => {
    const h = new Harness();
    h.seed();
    const context = h.context();
    const stop = action(() => ({
      outcome: 'gone',
      requestCharge: STOP_LIKE_CHARGE,
      refusal: notFoundRefusal('Cook not found', context),
    }));

    const response = await stop.run(h);

    expect(response.status).toBe(404);
    expect(response.jsonBody).toEqual({
      error: 'NOT_FOUND',
      message: 'Cook not found',
      requestId: 'inv-950',
    });
    expect(charge(response)).toBe(String(COOKS_READ_CHARGE + OWNERSHIP_CHARGE + STOP_LIKE_CHARGE));
    expect(h.outputs()).toEqual([undefined, undefined]);
  });

  it("sets the write's messages, then runs the after-apply step and adds its charge", async () => {
    const h = new Harness();
    h.seed();
    const seenAtAfter: unknown[] = [];
    const stop = action(() => ({
      outcome: 'stopped',
      requestCharge: STOP_LIKE_CHARGE,
      cook: completed,
      messages: [message],
      afterApply: async () => {
        seenAtAfter.push(...h.outputs());
        return { requestCharge: AFTER_CHARGE };
      },
    }));

    const response = await stop.run(h);

    expect(response.status).toBe(200);
    expect(response.jsonBody).toBe(completed);
    expect(seenAtAfter).toEqual([[message]]);
    expect(charge(response)).toBe(
      String(COOKS_READ_CHARGE + OWNERSHIP_CHARGE + STOP_LIKE_CHARGE + AFTER_CHARGE)
    );
  });

  it("answers the after-apply step's refusal with every charge, the messages still sent", async () => {
    const h = new Harness();
    h.seed();
    const stop = action(() => ({
      outcome: 'stopped',
      requestCharge: STOP_LIKE_CHARGE,
      cook: completed,
      messages: [message],
      afterApply: async () => ({
        requestCharge: AFTER_CHARGE,
        refusal: { status: 503, body: { error: 'DEVICE_TWIN_UPDATE_FAILED' } },
      }),
    }));

    const response = await stop.run(h);

    expect(response.status).toBe(503);
    expect(response.jsonBody).toEqual({ error: 'DEVICE_TWIN_UPDATE_FAILED' });
    expect(charge(response)).toBe(
      String(COOKS_READ_CHARGE + OWNERSHIP_CHARGE + STOP_LIKE_CHARGE + AFTER_CHARGE)
    );
    expect(h.outputs()).toEqual([[message]]);
  });

  it("is 500 with the command's message and failure class when the Device read throws", async () => {
    const h = new Harness();
    h.seed();
    h.deps.getDeviceOwnership = async () => {
      throw new Error('https://secret-account.documents.azure.com failed');
    };
    const stop = action(() => ({ outcome: 'stopped', requestCharge: 0, cook: completed }));

    const response = await stop.run(h);

    expect(response.status).toBe(500);
    expect(response.jsonBody).toEqual({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to test-stop',
      requestId: 'inv-950',
    });
    expect(charge(response)).toBe(String(COOKS_READ_CHARGE));
    expect(h.errors).toEqual(['testStop failed: cosmos_test_failed']);
    expect(stop.calls).toEqual([]);
    expect(h.outputs()).toEqual([undefined]);
  });

  it('is 500 with no charge header when the Cook read throws without a charge', async () => {
    const h = new Harness();
    const repository = h.repository;
    h.deps.getRepository = () => ({
      getCook: async () => {
        throw new Error('credential unavailable');
      },
      updateActiveCook: (...args) => repository.updateActiveCook(...args),
    });
    const stop = action(() => ({ outcome: 'stopped', requestCharge: 0, cook: completed }));

    const response = await stop.run(h);

    expect(response.status).toBe(500);
    expect(response.jsonBody).toMatchObject({ message: 'Failed to test-stop' });
    expect(charge(response)).toBeNull();
    expect(h.ownershipReads).toBe(0);
    expect(stop.calls).toEqual([]);
    expect(h.outputs()).toEqual([undefined]);
  });
});
