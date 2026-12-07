import { HttpRequest, InvocationContext } from '@azure/functions';
// Contract types come from the shared package — the handler no longer declares
// its own Cook/StartCookRequest, so the spec exercises the canonical shapes.
// All cross-module imports here are TYPE-ONLY (erased at runtime): the real
// modules are pulled in via require() AFTER valid env is arranged, because the
// cooks repository → shared adapter runs a fail-loud config guard at module
// load that throws without env (exactly as the adapter/repository specs do).
import type { Cook, CutRequest, StartCookRequest } from '@meatgeekv2/api-interfaces';
import type { StartCookDeps } from './start-cook';
import type { SignalROutputMessage } from '../signalr/envelope';
import type { StartCookResult } from '../../shared/cosmos/cooks-repository';
import { changeOn, toCook, type ActiveCookEvent } from './active-cook/active-cook';
import type { PrincipalResult } from '../../shared/auth/principal';
import type { DeviceOwnership } from '../../shared/cosmos/devices-repository';
import { CUT_ACCEPTED, CUT_REJECTIONS } from './cut-requests.testing';

const INVOCATION_ID = 'inv-42';

// A representative tenant-namespaced identity ("<tid>:<oid>") — the shape the
// Easy Auth principal helper produces. Deliberately NOT 'user-1'.
const PRINCIPAL_USER_ID = 'tenant-abc:oid-123';

// The adapter's fail-loud guard demands these three at module load. Values are
// inert placeholders — no test ever reaches Azure (the repository is injected).
const VALID_ENV = {
  COSMOSDB__accountEndpoint: 'https://mgv2-secret-account.documents.azure.com/',
  COSMOSDB_DATABASE_NAME: 'meatgeek-v2-dev-db',
  COSMOSDB_COOKS_CONTAINER_NAME: 'cooks',
};

// Populated once via require() after env is set. `signalROutput` MUST come from
// the same fresh module graph the handler imported, or the identity check the
// handler does (`output === signalROutput`) would never match a separately
// imported instance.
let startCookHandler: typeof import('./start-cook').startCookHandler;
let signalROutput: unknown;
let DeviceTwinSyncErrorClass: typeof import('../../shared/iothub/device-twin-sync').DeviceTwinSyncError;

beforeAll(() => {
  jest.resetModules();
  for (const [key, value] of Object.entries(VALID_ENV)) {
    process.env[key] = value;
  }
  startCookHandler = (require('./start-cook') as typeof import('./start-cook')).startCookHandler;
  signalROutput = (require('../signalr/envelope') as typeof import('../signalr/envelope'))
    .signalROutput;
  DeviceTwinSyncErrorClass = (
    require('../../shared/iothub/device-twin-sync') as typeof import('../../shared/iothub/device-twin-sync')
  ).DeviceTwinSyncError;
});

function mockRequest(
  body: Partial<StartCookRequest> | Record<string, unknown>,
  requestIdHeader?: string,
  extraHeaders: Record<string, string> = {}
): HttpRequest {
  const headers = new Map<string, string>(Object.entries(extraHeaders));
  if (requestIdHeader !== undefined) {
    headers.set('X-Request-ID', requestIdHeader);
  }
  return {
    json: async () => body,
    headers: { get: (k: string) => headers.get(k) ?? null },
    query: { get: () => null },
    params: {},
  } as unknown as HttpRequest;
}

interface Captured {
  ctx: InvocationContext;
  messages: () => SignalROutputMessage[] | undefined;
  warnings: string[];
  logs: string[];
}

function mockContext(): Captured {
  let captured: SignalROutputMessage[] | undefined;
  const warnings: string[] = [];
  const logs: string[] = [];
  const ctx = {
    invocationId: INVOCATION_ID,
    log: (message: unknown) => void logs.push(String(message)),
    warn: (message: string) => void warnings.push(message),
    error: () => undefined,
    extraOutputs: {
      set: (output: unknown, value: unknown) => {
        if (output === signalROutput) {
          captured = value as SignalROutputMessage[];
        }
      },
    },
  } as unknown as InvocationContext;
  return { ctx, messages: () => captured, warnings, logs };
}

/**
 * An in-memory model of CooksRepository.startCook: it records every write and
 * answers like the real batch does — a known id is a replay, a device held by a
 * non-terminal cook is busy, otherwise the cook is created and takes the device.
 * `echoResource` toggles whether the store echoes the stored resource or the
 * handler falls back to its own copy (the repository's `stored ?? cook`).
 * #799: every stored document goes through a JSON round trip, as Cosmos
 * stores it, so a test cannot pass on an object the real store never returns.
 */
function fakeRepository(opts: { echoResource?: boolean } = {}) {
  const echoResource = opts.echoResource ?? true;
  const writes: Cook[] = [];
  const stored = new Map<string, Cook>();
  const store = (cook: Cook): void => void stored.set(cook.id, JSON.parse(JSON.stringify(cook)));
  const deviceHolder = new Map<string, string>();
  /** The stored cook `id`; a test that names one never stored is wrong. */
  const storedCook = (id: string): Cook => {
    const cook = stored.get(id);
    if (cook === undefined) throw new Error(`no stored cook ${id}`);
    return cook;
  };
  return {
    writes,
    stored,
    storedCook,
    /** Seed an active cook that holds its device, synchronously. */
    seedActive(cook: Cook) {
      store(cook);
      deviceHolder.set(cook.deviceId, cook.id);
    },
    /** Model a stop: the cook completes and its device is released. */
    complete(id: string) {
      const cook = storedCook(id);
      store({ ...cook, status: 'completed' });
      deviceHolder.delete(cook.deviceId);
    },
    /** #799: an Active Cook write, as CooksRepository.updateActiveCook makes
     *  it: the change's fields over the stored document, replaced whole, and
     *  only while the Cook is active. */
    apply(id: string, event: ActiveCookEvent): 'updated' | 'unchanged' | 'notActive' {
      const cook = storedCook(id);
      if (cook.status !== 'active') return 'notActive';
      const fields = changeOn(event)(cook);
      if (fields === undefined) return 'unchanged';
      store({ ...cook, ...fields });
      return 'updated';
    },
    startCook: async (cook: Cook): Promise<StartCookResult> => {
      const existing = stored.get(cook.id);
      if (existing) {
        // As CooksRepository.startCook: the stored cook, projected by toCook.
        return { outcome: 'replayed', cook: toCook(existing), requestCharge: 2 };
      }
      const holder = deviceHolder.get(cook.deviceId);
      if (holder) {
        return { outcome: 'deviceBusy', activeCookId: holder, requestCharge: 3 };
      }
      writes.push(cook);
      store(cook);
      deviceHolder.set(cook.deviceId, cook.id);
      // As CooksRepository.startCook: projected by toCook.
      return {
        outcome: 'created',
        cook: toCook(echoResource ? storedCook(cook.id) : cook),
        requestCharge: 7.42,
      };
    },
  };
}

/** RU the fake ownership read reports, so tests can see it summed into the header. */
const OWNERSHIP_CHARGE = 1;

/**
 * HAR-26: a fake devices ownership read. Every device is `owned` by the caller
 * unless `statuses` says otherwise; `calls` records each read.
 */
function fakeOwnership(statuses: Record<string, 'foreign' | 'unknown'> = {}) {
  const calls: Array<{ userId: string; deviceId: string }> = [];
  return {
    calls,
    getDeviceOwnership: async (userId: string, deviceId: string): Promise<DeviceOwnership> => {
      calls.push({ userId, deviceId });
      const status = statuses[deviceId];
      if (status) {
        return { status, requestCharge: OWNERSHIP_CHARGE };
      }
      return {
        status: 'owned',
        device: { id: deviceId, userId, name: deviceId } as never,
        requestCharge: OWNERSHIP_CHARGE,
      };
    },
  };
}

/** HAR-66: a recorded call to the injected device twin sync. */
interface TwinSyncCall {
  readonly userId: string;
  readonly deviceId: string;
  readonly correlationId: string;
}

/**
 * HAR-66: a fake device twin sync. It records each call; with `failWith` it
 * throws a DeviceTwinSyncError with that reason (from the handler's own module
 * graph, so the handler's instanceof check matches).
 */
function fakeTwinSync(failWith?: string) {
  const calls: TwinSyncCall[] = [];
  return {
    calls,
    sync: async (userId: string, deviceId: string, correlationId: string) => {
      calls.push({ userId, deviceId, correlationId });
      if (failWith !== undefined) {
        throw new DeviceTwinSyncErrorClass(failWith, TWIN_FAILURE_CHARGE);
      }
      return { outcome: 'patched' as const, requestCharge: 0 };
    },
  };
}

/** RU a failing fake sync reports, so tests can see it summed into the header. */
const TWIN_FAILURE_CHARGE = 2;

/** The default for tests that are not about the twin. */
const noTwinSync = fakeTwinSync().sync;

/** Deps that authenticate as PRINCIPAL_USER_ID and capture repository writes. */
function authedDeps(
  repo = fakeRepository(),
  ownership = fakeOwnership()
): {
  deps: StartCookDeps;
  writes: Cook[];
} {
  const deps: StartCookDeps = {
    resolvePrincipal: (): PrincipalResult => ({
      authenticated: true,
      principal: {
        userId: PRINCIPAL_USER_ID,
        objectId: 'oid-123',
        tenantId: 'tenant-abc',
      },
    }),
    getRepository: () => repo,
    syncDeviceTwin: noTwinSync,
    getDeviceOwnership: ownership.getDeviceOwnership,
  };
  return { deps, writes: repo.writes };
}

const COOK_ID = '6f1c2b8e-3d4a-4f6b-9c7d-0e1f2a3b4c5d';
const OTHER_COOK_ID = 'a0b1c2d3-e4f5-4a6b-8c7d-8e9f0a1b2c3d';

const validBody: StartCookRequest = {
  id: COOK_ID,
  name: 'Weekend Brisket',
  deviceId: 'meatgeek3',
};

const CUTS: CutRequest[] = [
  {
    id: 'cut-1',
    name: 'Brisket',
    meatType: 'brisket',
    weight: 12,
    foodPort: 1 as const,
    milestones: [{ id: 'wrap', temperature: 165, action: 'Wrap', smokerTarget: 250 }],
  },
];

describe('startCookHandler: Smoker Target, Smoker Range and Smoker Ready (#368)', () => {
  type Stored = Cook & Record<string, unknown>;

  it('starts the history with the Smoker Target and Smoker Ready pending', async () => {
    const { deps, writes } = authedDeps();

    await startCookHandler(
      mockRequest({ ...validBody, smokerTarget: 225 }),
      mockContext().ctx,
      deps
    );

    const stored = writes[0] as Stored;
    expect(stored['smokerTargets']).toEqual([{ temperature: 225, setAt: stored.startTime }]);
    expect(stored['smokerReady']).toEqual({ state: 'pending' });
    expect(stored['smokerRange']).toBe(25);
  });

  it("applies the Owner's default Smoker Range at start", async () => {
    const { deps, writes } = authedDeps();
    const asked: string[] = [];

    const res = await startCookHandler(mockRequest(validBody), mockContext().ctx, {
      ...deps,
      ownerDefaultSmokerRange: async userId => {
        asked.push(userId);
        return 15;
      },
    });

    expect(asked).toEqual([PRINCIPAL_USER_ID]);
    const stored = writes[0] as Stored;
    expect(stored['smokerRange']).toBe(15);
    expect(stored['smokerTargets']).toEqual([]);
    // #369: returned on the Cook; the rule's own state is not.
    expect(res.jsonBody).toMatchObject({
      smokerRange: 15,
      smokerTargets: [],
      smokerReady: { state: 'pending' },
    });
    expect(res.jsonBody).not.toHaveProperty('smokerReadyStored');
  });

  it.each([
    ['no default', async () => undefined],
    ['a default that is not a Smoker Range', async () => -3],
    [
      'a profile read that fails',
      async () => {
        throw new Error('cosmos down');
      },
    ],
  ])('falls back to ±25 °F for %s', async (_name, read) => {
    const { deps, writes } = authedDeps();

    const res = await startCookHandler(mockRequest(validBody), mockContext().ctx, {
      ...deps,
      ownerDefaultSmokerRange: read as () => Promise<number | undefined>,
    });

    expect(res.status).toBe(201);
    expect((writes[0] as Stored)['smokerRange']).toBe(25);
  });
});

describe('startCookHandler', () => {
  it('writes exactly one cook partitioned on the authenticated principal, then emits', async () => {
    const { ctx, messages } = mockContext();
    const { deps, writes } = authedDeps();

    const res = await startCookHandler(mockRequest(validBody), ctx, deps);

    // Exactly one write, addressed to the authenticated identity's partition.
    expect(writes).toHaveLength(1);
    expect(writes[0].userId).toBe(PRINCIPAL_USER_ID);
    expect(writes[0].deviceId).toBe(validBody.deviceId);
    expect(writes[0].status).toBe('active');

    // The 201 body is the persisted cook, carrying the identity userId.
    expect(res.status).toBe(201);
    const persisted = res.jsonBody as Cook;
    expect(persisted.userId).toBe(PRINCIPAL_USER_ID);
    expect(persisted.id).toBe(writes[0].id);
    // MG-84: the id is the one the client sent, not a server-minted one.
    expect(persisted.id).toBe(COOK_ID);

    // Emitted only after the write, delivered to the OWNER: the authenticated
    // principal's userId (HAR-57, MG-30), never the deviceId.
    const msgs = messages();
    expect(msgs).toHaveLength(1);
    const [msg] = msgs!;
    expect(msg.target).toBe('cook_started');
    expect(msg.userId).toBe(PRINCIPAL_USER_ID);
    expect(msg.userId).not.toBe(validBody.deviceId);

    const envelope = msg.arguments[0];
    expect(envelope.type).toBe('cook_started');
    expect(envelope.deviceId).toBe(validBody.deviceId);
    expect(envelope.cookId).toBe(envelope.payload.id);
    expect(envelope.payload.id).toBe(persisted.id);
  });

  describe('#250: the lock-screen broadcast channel', () => {
    it('a new cook carries the channel its activities subscribe to', async () => {
      const { ctx } = mockContext();
      const { deps, writes } = authedDeps();

      const res = await startCookHandler(mockRequest(validBody), ctx, {
        ...deps,
        createActivityChannel: async () => 'channel-abc',
      });

      expect(res.status).toBe(201);
      expect(writes[0].liveActivityChannelId).toBe('channel-abc');
      expect((res.jsonBody as Cook).liveActivityChannelId).toBe('channel-abc');
    });

    it('a channel Apple did not create, or a failure, never fails the start', async () => {
      for (const createActivityChannel of [
        async () => undefined,
        async () => {
          throw new Error('apns_unreachable');
        },
      ]) {
        const { ctx } = mockContext();
        const { deps, writes } = authedDeps();

        const res = await startCookHandler(mockRequest(validBody), ctx, {
          ...deps,
          createActivityChannel,
        });

        expect(res.status).toBe(201);
        expect(writes[0]).not.toHaveProperty('liveActivityChannelId');
      }
    });

    it('#329: a refused or unanswered create is one warning, and the cook still starts', async () => {
      const { ApnsClient } =
        require('../../shared/apns/apns-client') as typeof import('../../shared/apns/apns-client');
      const { activityChannelCreator } = require('./start-cook') as typeof import('./start-cook');
      const answers: Array<() => Promise<{ status: number; body: string }>> = [
        async () => ({
          status: 400,
          body: JSON.stringify({ reason: 'BroadcastFeatureNotEnabled' }),
        }),
        async () => {
          throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        },
      ];
      const expected = [
        'status=400 reason=BroadcastFeatureNotEnabled',
        'status=none reason=ECONNREFUSED',
      ];
      for (const [i, answer] of answers.entries()) {
        const { ctx, warnings } = mockContext();
        const { deps, writes } = authedDeps();
        const apns = new ApnsClient({
          transport: { send: answer },
          tokens: { get: async () => 'provider-token' },
          host: 'api.sandbox.push.apple.com',
          bundleId: 'com.meatgeek.ios',
        });

        const res = await startCookHandler(mockRequest(validBody), ctx, {
          ...deps,
          createActivityChannel: activityChannelCreator(() => apns),
        });

        expect(res.status).toBe(201);
        expect(writes[0]).not.toHaveProperty('liveActivityChannelId');
        expect(warnings).toEqual([
          `activity channel call failed op=create cookId=${validBody.id} ${expected[i]}`,
        ]);
      }
    });

    describe('#334: a start that creates no cook deletes the channel it made', () => {
      /** An ApnsClient on a fake transport: creates answer `channel-<n>`,
       *  deletes answer `deleteStatus`. `calls` records each in order. */
      function fakeApns(deleteStatus = 204) {
        const { ApnsClient } =
          require('../../shared/apns/apns-client') as typeof import('../../shared/apns/apns-client');
        const { activityChannelCreator, activityChannelDeleter } =
          require('./start-cook') as typeof import('./start-cook');
        const calls: string[] = [];
        let created = 0;
        const apns = new ApnsClient({
          transport: {
            send: async request => {
              if (request.method === 'DELETE') {
                calls.push(`delete ${request.headers['apns-channel-id']}`);
                return { status: deleteStatus, body: '' };
              }
              created += 1;
              calls.push(`create channel-${created}`);
              return { status: 201, body: '', channelId: `channel-${created}` };
            },
          },
          tokens: { get: async () => 'provider-token' },
          host: 'api.sandbox.push.apple.com',
          bundleId: 'com.meatgeek.ios',
        });
        return {
          calls,
          channelDeps: {
            createActivityChannel: activityChannelCreator(() => apns),
            deleteActivityChannel: activityChannelDeleter(() => apns),
          },
        };
      }

      it('a created cook keeps its channel: one create, no delete', async () => {
        const { ctx } = mockContext();
        const { deps, writes } = authedDeps();
        const apns = fakeApns();

        const res = await startCookHandler(mockRequest(validBody), ctx, {
          ...deps,
          ...apns.channelDeps,
        });

        expect(res.status).toBe(201);
        expect(writes[0].liveActivityChannelId).toBe('channel-1');
        expect(apns.calls).toEqual(['create channel-1']);
      });

      it('409 COOK_ALREADY_ACTIVE: one create, then one delete of that channel', async () => {
        const { ctx } = mockContext();
        const repo = fakeRepository();
        repo.seedActive({ ...validBody, id: OTHER_COOK_ID, userId: PRINCIPAL_USER_ID } as Cook);
        const { deps } = authedDeps(repo);
        const apns = fakeApns();

        const res = await startCookHandler(mockRequest(validBody), ctx, {
          ...deps,
          ...apns.channelDeps,
        });

        expect(res.status).toBe(409);
        expect(apns.calls).toEqual(['create channel-1', 'delete channel-1']);
      });

      it('#510: the create and the cleanup delete are each one info line', async () => {
        const { ctx, logs } = mockContext();
        const repo = fakeRepository();
        repo.seedActive({ ...validBody, id: OTHER_COOK_ID, userId: PRINCIPAL_USER_ID } as Cook);
        const { deps } = authedDeps(repo);
        const apns = fakeApns();

        await startCookHandler(mockRequest(validBody), ctx, { ...deps, ...apns.channelDeps });

        expect(logs.filter(line => line.startsWith('activity channel call op='))).toEqual([
          `activity channel call op=create cookId=${validBody.id} status=201 channel=created`,
          `activity channel call op=delete cookId=${validBody.id} status=204`,
        ]);
      });

      it("a replay keeps the stored cook's channel and deletes the one it made", async () => {
        const repo = fakeRepository();
        const { deps } = authedDeps(repo);
        const apns = fakeApns();

        await startCookHandler(mockRequest(validBody), mockContext().ctx, {
          ...deps,
          ...apns.channelDeps,
        });
        const replay = await startCookHandler(mockRequest(validBody), mockContext().ctx, {
          ...deps,
          ...apns.channelDeps,
        });

        expect(replay.status).toBe(200);
        expect((replay.jsonBody as Cook).liveActivityChannelId).toBe('channel-1');
        expect(apns.calls).toEqual(['create channel-1', 'create channel-2', 'delete channel-2']);
      });

      it('422 COOK_ID_REUSED deletes the channel it made', async () => {
        const repo = fakeRepository();
        const { deps } = authedDeps(repo);
        const apns = fakeApns();

        await startCookHandler(mockRequest(validBody), mockContext().ctx, deps);
        const reused = await startCookHandler(
          mockRequest({ ...validBody, name: 'Something else' }),
          mockContext().ctx,
          { ...deps, ...apns.channelDeps }
        );

        expect(reused.status).toBe(422);
        expect(apns.calls).toEqual(['create channel-1', 'delete channel-1']);
      });

      describe('#799: a replay after the server has written to a Cook with no Cuts', () => {
        const body = { ...validBody, smokerTarget: 225 };
        const after = (cook: Cook, seconds: number): string =>
          new Date(Date.parse(cook.startTime) + seconds * 1000).toISOString();

        /** The Cook's first Readings, inside its Smoker Range: Smoker Ready. */
        const smokerReady = (cook: Cook): ActiveCookEvent => ({
          kind: 'readingsArrived',
          deviceId: cook.deviceId,
          readings: [2, 3].map(s => ({
            deviceId: cook.deviceId,
            timestamp: after(cook, s),
            smokerTemp: 226,
          })),
          arrivedAt: new Date(after(cook, 4)),
        });

        it('after the first Reading (Smoker Ready) the same body is 200 with the stored Cook, no COOK_STARTED, its channel deleted', async () => {
          const repo = fakeRepository();
          const { deps } = authedDeps(repo);
          const apns = fakeApns();
          const channelDeps = { ...deps, ...apns.channelDeps };
          await startCookHandler(mockRequest(body), mockContext().ctx, channelDeps);

          expect(repo.apply(COOK_ID, smokerReady(repo.storedCook(COOK_ID)))).toBe('updated');
          const written = repo.storedCook(COOK_ID);
          // The write the issue saw: Smoker Ready, and the empty Cut list stored.
          expect(toCook(written).smokerReady?.readyAt).toBeDefined();
          expect(written.cuts).toEqual([]);

          const retry = mockContext();
          const replay = await startCookHandler(mockRequest(body), retry.ctx, channelDeps);

          expect(replay.status).toBe(200);
          expect(replay.jsonBody).toEqual(toCook(written));
          expect(retry.messages()).toBeUndefined();
          expect(repo.writes).toHaveLength(1);
          expect(apns.calls).toEqual(['create channel-1', 'create channel-2', 'delete channel-2']);
        });

        // The Milestone rule's write on a Cook with no Cuts is the Readings
        // write above (its `cuts: []`); an acknowledgement has no Milestone to
        // act on, so it writes nothing.
        it('a Milestone acknowledgement on a Cook without Cuts writes nothing, so the replay is 200', async () => {
          const repo = fakeRepository();
          const { deps } = authedDeps(repo);
          await startCookHandler(mockRequest(body), mockContext().ctx, deps);
          const started = repo.storedCook(COOK_ID);

          const acknowledged = repo.apply(COOK_ID, {
            kind: 'milestoneAcknowledged',
            milestoneId: 'wrap',
            at: after(started, 60),
          });
          const replay = await startCookHandler(mockRequest(body), mockContext().ctx, deps);

          expect(acknowledged).toBe('unchanged');
          expect(repo.storedCook(COOK_ID).cuts).toBeUndefined();
          expect(replay.status).toBe(200);
        });

        it.each([
          ['name', { name: 'Different Brisket' }],
          ['Smoker Target', { smokerTarget: 250 }],
          ['Cut added', { cuts: CUTS }],
        ])(
          'a body with another %s is still 422 COOK_ID_REUSED after the write',
          async (_field, change) => {
            const repo = fakeRepository();
            const { deps } = authedDeps(repo);
            await startCookHandler(mockRequest(body), mockContext().ctx, deps);
            repo.apply(COOK_ID, smokerReady(repo.storedCook(COOK_ID)));

            const reuse = mockContext();
            const res = await startCookHandler(
              mockRequest({ ...body, ...change }),
              reuse.ctx,
              deps
            );

            expect(res.status).toBe(422);
            expect(res.jsonBody).toMatchObject({ error: 'COOK_ID_REUSED' });
            expect(reuse.messages()).toBeUndefined();
            expect(repo.writes).toHaveLength(1);
          }
        );
      });

      it('a write that throws keeps the channel (it may have committed), and is still a 500', async () => {
        const { deps } = authedDeps();
        const apns = fakeApns();

        const res = await startCookHandler(mockRequest(validBody), mockContext().ctx, {
          ...deps,
          getRepository: () => ({
            startCook: async () => {
              throw Object.assign(new Error('boom'), { statusCode: 503 });
            },
          }),
          ...apns.channelDeps,
        });

        expect(res.status).toBe(500);
        expect(apns.calls).toEqual(['create channel-1']);
      });

      it('no channel made, nothing deleted', async () => {
        const repo = fakeRepository();
        const { deps } = authedDeps(repo);
        let deletes = 0;

        await startCookHandler(mockRequest(validBody), mockContext().ctx, deps);
        const replay = await startCookHandler(mockRequest(validBody), mockContext().ctx, {
          ...deps,
          createActivityChannel: async () => undefined,
          deleteActivityChannel: async () => void (deletes += 1),
        });

        expect(replay.status).toBe(200);
        expect(deletes).toBe(0);
      });

      it('a refused delete is one warning and does not change the answer', async () => {
        const { ctx, warnings } = mockContext();
        const repo = fakeRepository();
        repo.seedActive({ ...validBody, id: OTHER_COOK_ID, userId: PRINCIPAL_USER_ID } as Cook);
        const { deps } = authedDeps(repo);
        const apns = fakeApns(500);

        const res = await startCookHandler(mockRequest(validBody), ctx, {
          ...deps,
          ...apns.channelDeps,
        });

        expect(res.status).toBe(409);
        expect(warnings).toEqual([
          `activity channel call failed op=delete cookId=${validBody.id} status=500 reason=none`,
        ]);
      });

      it('a delete that throws does not change the answer', async () => {
        const { ctx } = mockContext();
        const repo = fakeRepository();
        repo.seedActive({ ...validBody, id: OTHER_COOK_ID, userId: PRINCIPAL_USER_ID } as Cook);
        const { deps } = authedDeps(repo);
        const deleted: string[] = [];

        const res = await startCookHandler(mockRequest(validBody), ctx, {
          ...deps,
          createActivityChannel: async () => 'channel-abc',
          deleteActivityChannel: async channelId => {
            deleted.push(channelId);
            throw new Error('apns_unreachable');
          },
        });

        expect(deleted).toEqual(['channel-abc']);
        expect(res.status).toBe(409);
      });
    });
  });

  describe("#251: the cook is started on the lock screen of the owner's phones", () => {
    const ORIGIN = 'a'.repeat(64);

    function recordingStarts() {
      const calls: Array<{ cook: Cook; unit: string; exceptTokenId?: string }> = [];
      return {
        calls,
        startActivities: async (cook: Cook, unit: string, exceptTokenId?: string) => {
          calls.push({ cook, unit, exceptTokenId });
          return { attempted: 1, accepted: 1 };
        },
      };
    }

    it('a new cook starts its activity by push, skipping the phone that started it', async () => {
      const { ctx } = mockContext();
      const { deps } = authedDeps();
      const starts = recordingStarts();

      const res = await startCookHandler(
        mockRequest(validBody, undefined, { 'x-push-token-id': ORIGIN }),
        ctx,
        { ...deps, createActivityChannel: async () => 'channel-abc', ...starts }
      );

      expect(res.status).toBe(201);
      expect(starts.calls).toHaveLength(1);
      expect(starts.calls[0].cook.id).toBe(COOK_ID);
      expect(starts.calls[0].cook.liveActivityChannelId).toBe('channel-abc');
      expect(starts.calls[0].unit).toBe('fahrenheit');
      expect(starts.calls[0].exceptTokenId).toBe(ORIGIN);
    });

    it('started from the web (no phone named), every phone gets one', async () => {
      const { ctx } = mockContext();
      const { deps } = authedDeps();
      const starts = recordingStarts();

      await startCookHandler(
        mockRequest(validBody, undefined, { 'x-push-token-id': 'not-a-token-id' }),
        ctx,
        { ...deps, ...starts }
      );

      expect(starts.calls).toHaveLength(1);
      expect(starts.calls[0].exceptTokenId).toBeUndefined();
    });

    it('a replayed start sends no second push-to-start', async () => {
      const { ctx } = mockContext();
      const repo = fakeRepository();
      const { deps } = authedDeps(repo);
      const starts = recordingStarts();

      await startCookHandler(mockRequest(validBody), ctx, { ...deps, ...starts });
      await startCookHandler(mockRequest(validBody), mockContext().ctx, { ...deps, ...starts });

      expect(starts.calls).toHaveLength(1);
    });

    it('the twin sync does not wait for the push-to-starts, and the response waits for both', async () => {
      const { ctx } = mockContext();
      const { deps } = authedDeps();
      let releasePushes: () => void = () => undefined;
      const pushesOut = new Promise<void>(resolve => {
        releasePushes = resolve;
      });
      let twinSynced = false;
      let pushesDone = false;

      const pending = startCookHandler(mockRequest(validBody), ctx, {
        ...deps,
        syncDeviceTwin: async (...args) => {
          const result = await deps.syncDeviceTwin(...args);
          twinSynced = true;
          releasePushes();
          return result;
        },
        startActivities: async () => {
          await pushesOut;
          pushesDone = true;
          return { attempted: 1, accepted: 1 };
        },
      });

      const res = await pending;
      expect(twinSynced).toBe(true);
      expect(pushesDone).toBe(true);
      expect(res.status).toBe(201);
    });

    it('a failed push-to-start never fails the start', async () => {
      const { ctx } = mockContext();
      const { deps } = authedDeps();

      const res = await startCookHandler(mockRequest(validBody), ctx, {
        ...deps,
        startActivities: async () => {
          throw new Error('apns_unreachable');
        },
      });

      expect(res.status).toBe(201);
    });
  });

  it('never persists or returns the retired user-1 tenant', async () => {
    const { ctx, messages } = mockContext();
    const { deps, writes } = authedDeps();

    const res = await startCookHandler(mockRequest(validBody), ctx, deps);

    expect(writes[0].userId).not.toBe('user-1');
    expect((res.jsonBody as Cook).userId).not.toBe('user-1');
    expect(JSON.stringify(res.jsonBody)).not.toContain('user-1');
    expect(JSON.stringify(messages())).not.toContain('user-1');
  });

  it('returns 401 with no write and no SignalR emit when unauthenticated', async () => {
    const { ctx, messages } = mockContext();
    const repo = fakeRepository();
    const deps: StartCookDeps = {
      resolvePrincipal: (): PrincipalResult => ({
        authenticated: false,
        reason: 'principal_header_missing',
      }),
      getRepository: () => repo,
      syncDeviceTwin: noTwinSync,
      getDeviceOwnership: fakeOwnership().getDeviceOwnership,
    };

    const res = await startCookHandler(mockRequest(validBody), ctx, deps);

    expect(res.status).toBe(401);
    expect((res.jsonBody as { error: string }).error).toBe('UNAUTHENTICATED');
    expect(repo.writes).toHaveLength(0);
    expect(messages()).toBeUndefined();
  });

  it('returns a sanitized 5xx with no SignalR emit when the repository fails', async () => {
    const { ctx, messages } = mockContext();
    const deps: StartCookDeps = {
      resolvePrincipal: (): PrincipalResult => ({
        authenticated: true,
        principal: {
          userId: PRINCIPAL_USER_ID,
          objectId: 'oid-123',
          tenantId: 'tenant-abc',
        },
      }),
      getRepository: () => ({
        startCook: async () => {
          // A Cosmos-style error whose message carries an account endpoint — it
          // must NOT surface in the response body.
          throw Object.assign(new Error('request to https://acct.documents.azure.com failed'), {
            code: 503,
          });
        },
      }),
      syncDeviceTwin: noTwinSync,
      getDeviceOwnership: fakeOwnership().getDeviceOwnership,
    };

    const res = await startCookHandler(mockRequest(validBody), ctx, deps);

    expect(res.status).toBe(500);
    const body = res.jsonBody as { error: string; message: string };
    expect(body.error).toBe('INTERNAL_SERVER_ERROR');
    // Sanitized: no account/endpoint text leaks into the response.
    expect(JSON.stringify(res.jsonBody)).not.toContain('documents.azure.com');
    // Write failed before the emit — no envelope was set.
    expect(messages()).toBeUndefined();
  });

  it('emits COOK_STARTED only after the write, using the persisted document', async () => {
    const { ctx, messages } = mockContext();
    // Repository does NOT echo the resource, so the handler falls back to the
    // in-memory cook — the emitted payload must still be internally consistent.
    const { deps } = authedDeps(fakeRepository({ echoResource: false }));

    const res = await startCookHandler(mockRequest(validBody), ctx, deps);

    expect(res.status).toBe(201);
    const msgs = messages();
    expect(msgs).toHaveLength(1);
    expect(msgs![0].arguments[0].payload.id).toBe((res.jsonBody as Cook).id);
    expect(msgs![0].arguments[0].payload.userId).toBe(PRINCIPAL_USER_ID);
  });

  it('propagates the X-Request-ID header as the correlation id when present', async () => {
    const { ctx, messages } = mockContext();
    const { deps } = authedDeps();

    await startCookHandler(mockRequest(validBody, 'req-abc'), ctx, deps);

    expect(messages()![0].arguments[0].correlation.id).toBe('req-abc');
  });

  it('falls back to the invocation id for correlation when no X-Request-ID header is present', async () => {
    const { ctx, messages } = mockContext();
    const { deps } = authedDeps();

    await startCookHandler(mockRequest(validBody), ctx, deps);

    expect(messages()![0].arguments[0].correlation.id).toBe(INVOCATION_ID);
  });

  it.each([
    ['name', { id: COOK_ID, deviceId: 'meatgeek3' }],
    ['deviceId', { id: COOK_ID, name: 'x' }],
    ['id', { name: 'x', deviceId: 'meatgeek3' }],
  ])(
    'returns 400 with no write and no SignalR message when %s is missing',
    async (_field, body) => {
      const { ctx, messages } = mockContext();
      const { deps, writes } = authedDeps();

      const res = await startCookHandler(mockRequest(body), ctx, deps);

      expect(res.status).toBe(400);
      expect(writes).toHaveLength(0);
      expect(messages()).toBeUndefined();
    }
  );

  it('returns 400 with no write when name is whitespace-only', async () => {
    const { ctx, messages } = mockContext();
    const { deps, writes } = authedDeps();

    const res = await startCookHandler(
      mockRequest({ id: COOK_ID, name: '   ', deviceId: 'meatgeek3' }),
      ctx,
      deps
    );

    expect(res.status).toBe(400);
    expect((res.jsonBody as { error: string }).error).toBe('VALIDATION_ERROR');
    expect(writes).toHaveLength(0);
    expect(messages()).toBeUndefined();
  });

  it('stores the trimmed name in the 201 body when name has surrounding whitespace', async () => {
    const { ctx } = mockContext();
    const { deps, writes } = authedDeps();

    const res = await startCookHandler(
      mockRequest({
        id: COOK_ID,
        name: '  Weekend Brisket  ',
        deviceId: 'meatgeek3',
      }),
      ctx,
      deps
    );

    expect(res.status).toBe(201);
    expect((res.jsonBody as Cook).name).toBe('Weekend Brisket');
    expect(writes[0].name).toBe('Weekend Brisket');
  });

  describe('MG-84 — retry-safe start', () => {
    it.each([
      ['not a UUID', 'cook-123'],
      ['empty', ''],
      ['a number', 42],
      ['a device lock id', 'active-device:meatgeek3'],
    ])('returns 400 with no write when id is %s', async (_label, id) => {
      const { ctx, messages } = mockContext();
      const { deps, writes } = authedDeps();

      const res = await startCookHandler(
        mockRequest({ ...validBody, id: id as unknown as string }),
        ctx,
        deps
      );

      expect(res.status).toBe(400);
      expect((res.jsonBody as { error: string }).error).toBe('VALIDATION_ERROR');
      expect(writes).toHaveLength(0);
      expect(messages()).toBeUndefined();
    });

    // The id rule is a module-level regex, evaluated once when start-cook's
    // modules load. These tests load a fresh copy inside the test so that
    // StrykerJS, which switches mutants per test, runs them against each mutant
    // of it; the handler loaded in beforeAll keeps the regex it was loaded with.
    function freshStartCookHandler(): typeof startCookHandler {
      let handler!: typeof startCookHandler;
      jest.isolateModules(() => {
        const module: typeof import('./start-cook') = require('./start-cook');
        handler = module.startCookHandler;
      });
      return handler;
    }

    // Each id is one change away from a valid UUID: text around it, one group
    // a character short or long, or one group holding a non-hex character.
    it.each([
      ['a UUID with text before it', `x${COOK_ID}`],
      ['a UUID with text after it', `${COOK_ID}x`],
      ['a UUID whose 1st group is 7 characters', '6f1c2b8-3d4a-4f6b-9c7d-0e1f2a3b4c5d'],
      ['a UUID whose 1st group is 9 characters', '6f1c2b8e0-3d4a-4f6b-9c7d-0e1f2a3b4c5d'],
      ['a UUID whose 2nd group is 3 characters', '6f1c2b8e-3d4-4f6b-9c7d-0e1f2a3b4c5d'],
      ['a UUID whose 3rd group is 5 characters', '6f1c2b8e-3d4a-4f6b0-9c7d-0e1f2a3b4c5d'],
      ['a UUID whose 4th group is 3 characters', '6f1c2b8e-3d4a-4f6b-9c7-0e1f2a3b4c5d'],
      ['a UUID whose 5th group is 11 characters', '6f1c2b8e-3d4a-4f6b-9c7d-0e1f2a3b4c5'],
      ['a UUID whose 5th group is 13 characters', '6f1c2b8e-3d4a-4f6b-9c7d-0e1f2a3b4c5d0'],
      ['a UUID with a non-hex 1st group', '6f1c2b8g-3d4a-4f6b-9c7d-0e1f2a3b4c5d'],
      ['a UUID with a non-hex 2nd group', '6f1c2b8e-3d4z-4f6b-9c7d-0e1f2a3b4c5d'],
      ['a UUID with a non-hex 3rd group', '6f1c2b8e-3d4a-4f6x-9c7d-0e1f2a3b4c5d'],
      ['a UUID with a non-hex 4th group', '6f1c2b8e-3d4a-4f6b-9c7q-0e1f2a3b4c5d'],
      ['a UUID with a non-hex 5th group', '6f1c2b8e-3d4a-4f6b-9c7d-0e1f2a3b4c5k'],
    ])('returns 400 with no write when id is %s', async (_label, id) => {
      const { ctx, messages } = mockContext();
      const { deps, writes } = authedDeps();

      const res = await freshStartCookHandler()(mockRequest({ ...validBody, id }), ctx, deps);

      expect(res.status).toBe(400);
      expect(res.jsonBody).toMatchObject({
        error: 'VALIDATION_ERROR',
        message: expect.stringMatching(/^id /),
      });
      expect(writes).toHaveLength(0);
      expect(messages()).toBeUndefined();
    });

    it.each([
      ['lowercase', '0123abcd-4567-89ef-abcd-0123456789ef'],
      ['uppercase', '0123ABCD-4567-89EF-ABCD-0123456789EF'],
    ])('accepts and stores a %s UUID id', async (_label, id) => {
      const { ctx } = mockContext();
      const { deps, writes } = authedDeps();

      const res = await freshStartCookHandler()(mockRequest({ ...validBody, id }), ctx, deps);

      expect(res.status).toBe(201);
      expect(res.jsonBody).toMatchObject({ id });
      expect(writes).toHaveLength(1);
      expect(writes[0].id).toBe(id);
    });

    it('a retry after success returns 200 with the original cook and emits no second COOK_STARTED', async () => {
      const repo = fakeRepository();
      const { deps } = authedDeps(repo);
      const first = mockContext();
      const created = await startCookHandler(mockRequest(validBody), first.ctx, deps);

      const retry = mockContext();
      const replayed = await startCookHandler(mockRequest(validBody), retry.ctx, deps);

      expect(created.status).toBe(201);
      expect(first.messages()).toHaveLength(1);
      expect(replayed.status).toBe(200);
      expect(replayed.jsonBody).toEqual(created.jsonBody);
      expect(retry.messages()).toBeUndefined();
      expect(repo.writes).toHaveLength(1);
    });

    it('a retry with the same body in a different key order is still a replay', async () => {
      const repo = fakeRepository();
      const { deps } = authedDeps(repo);
      const body = { ...validBody, smokerTarget: 225, cuts: CUTS };
      await startCookHandler(mockRequest(body), mockContext().ctx, deps);

      const retry = mockContext();
      const res = await startCookHandler(
        mockRequest({
          notes: undefined,
          cuts: CUTS.map(({ milestones, foodPort, ...cut }) => ({ foodPort, milestones, ...cut })),
          ...validBody,
          smokerTarget: 225,
        }),
        retry.ctx,
        deps
      );

      expect(res.status).toBe(200);
      expect(retry.messages()).toBeUndefined();
    });

    it('a replay of a cook that has since completed returns that cook, not a new one', async () => {
      const repo = fakeRepository();
      const { deps } = authedDeps(repo);
      await startCookHandler(mockRequest(validBody), mockContext().ctx, deps);
      repo.complete(COOK_ID);

      const retry = mockContext();
      const res = await startCookHandler(mockRequest(validBody), retry.ctx, deps);

      expect(res.status).toBe(200);
      expect((res.jsonBody as Cook).status).toBe('completed');
      expect(retry.messages()).toBeUndefined();
      expect(repo.writes).toHaveLength(1);
    });

    it.each([
      ['name', { name: 'Different Brisket' }],
      ['deviceId', { deviceId: 'meatgeek4' }],
      ['smokerTarget', { smokerTarget: 250 }],
      ['cuts', { cuts: CUTS }],
      ['notes', { notes: 'changed' }],
    ])(
      'the same id with a different %s returns 422 COOK_ID_REUSED with no write and no emit',
      async (_field, change) => {
        const repo = fakeRepository();
        const { deps } = authedDeps(repo);
        await startCookHandler(mockRequest(validBody), mockContext().ctx, deps);

        const reuse = mockContext();
        const res = await startCookHandler(
          mockRequest({ ...validBody, ...change }),
          reuse.ctx,
          deps
        );

        expect(res.status).toBe(422);
        expect(res.jsonBody).toEqual({
          error: 'COOK_ID_REUSED',
          message: expect.any(String),
          requestId: INVOCATION_ID,
        });
        expect(reuse.messages()).toBeUndefined();
        expect(repo.writes).toHaveLength(1);
      }
    );

    // #799: each Cut and Milestone the Owner wrote compares, not only how many.
    it.each([
      ['Cut name', [{ ...CUTS[0], name: 'Point' }]],
      [
        'Milestone temperature',
        [{ ...CUTS[0], milestones: [{ ...CUTS[0].milestones[0], temperature: 170 }] }],
      ],
    ])(
      'the same id with as many Cuts but another %s returns 422 COOK_ID_REUSED',
      async (_field, cuts) => {
        const repo = fakeRepository();
        const { deps } = authedDeps(repo);
        const body = { ...validBody, smokerTarget: 225, cuts: CUTS };
        await startCookHandler(mockRequest(body), mockContext().ctx, deps);

        const reuse = mockContext();
        const res = await startCookHandler(mockRequest({ ...body, cuts }), reuse.ctx, deps);

        expect(res.status).toBe(422);
        expect(res.jsonBody).toMatchObject({ error: 'COOK_ID_REUSED' });
        expect(reuse.messages()).toBeUndefined();
        expect(repo.writes).toHaveLength(1);
      }
    );

    it('distinct ids on different devices create distinct cooks, each announced once', async () => {
      const repo = fakeRepository();
      const { deps } = authedDeps(repo);
      const first = mockContext();
      const second = mockContext();

      const a = await startCookHandler(mockRequest(validBody), first.ctx, deps);
      const b = await startCookHandler(
        mockRequest({ ...validBody, id: OTHER_COOK_ID, deviceId: 'meatgeek4' }),
        second.ctx,
        deps
      );

      expect([a.status, b.status]).toEqual([201, 201]);
      expect((a.jsonBody as Cook).id).toBe(COOK_ID);
      expect((b.jsonBody as Cook).id).toBe(OTHER_COOK_ID);
      expect(repo.writes.map(cook => cook.id)).toEqual([COOK_ID, OTHER_COOK_ID]);
      expect(first.messages()).toHaveLength(1);
      expect(second.messages()).toHaveLength(1);
    });

    it('a second cook on a busy device returns 409 COOK_ALREADY_ACTIVE with the active cook id, no write, no emit', async () => {
      const repo = fakeRepository();
      const { deps } = authedDeps(repo);
      await startCookHandler(mockRequest(validBody), mockContext().ctx, deps);

      const busy = mockContext();
      const res = await startCookHandler(
        mockRequest({ ...validBody, id: OTHER_COOK_ID }),
        busy.ctx,
        deps
      );

      expect(res.status).toBe(409);
      expect(res.jsonBody).toEqual({
        error: 'COOK_ALREADY_ACTIVE',
        message: expect.any(String),
        requestId: INVOCATION_ID,
        activeCookId: COOK_ID,
      });
      expect(busy.messages()).toBeUndefined();
      expect(repo.writes).toHaveLength(1);
    });

    it('once the active cook is stopped, a new cook on the same device is created', async () => {
      const repo = fakeRepository();
      const { deps } = authedDeps(repo);
      await startCookHandler(mockRequest(validBody), mockContext().ctx, deps);
      repo.complete(COOK_ID);

      const next = mockContext();
      const res = await startCookHandler(
        mockRequest({ ...validBody, id: OTHER_COOK_ID }),
        next.ctx,
        deps
      );

      expect(res.status).toBe(201);
      expect(next.messages()).toHaveLength(1);
    });
  });

  describe('HAR-26 — only the device owner can start a cook (MG-88, MG-83)', () => {
    it('owned device: reads ownership for the caller and device, writes the cook, returns 201', async () => {
      const repo = fakeRepository();
      const ownership = fakeOwnership();
      const { deps } = authedDeps(repo, ownership);
      const { ctx, messages } = mockContext();

      const res = await startCookHandler(mockRequest(validBody), ctx, deps);

      expect(res.status).toBe(201);
      expect(ownership.calls).toEqual([{ userId: PRINCIPAL_USER_ID, deviceId: 'meatgeek3' }]);
      expect(repo.writes).toHaveLength(1);
      expect(messages()).toHaveLength(1);
    });

    it.each(['foreign', 'unknown'] as const)(
      '%s device: 403 DEVICE_NOT_OWNED, no startCook call, no SignalR output',
      async status => {
        const startCook = jest.fn();
        const { deps } = authedDeps(fakeRepository(), fakeOwnership({ meatgeek3: status }));
        const { ctx, messages } = mockContext();

        const res = await startCookHandler(mockRequest(validBody), ctx, {
          ...deps,
          getRepository: () => ({ startCook }),
        });

        expect(res.status).toBe(403);
        expect(res.jsonBody).toEqual({
          error: 'DEVICE_NOT_OWNED',
          message: 'The device is not registered to the caller.',
          requestId: INVOCATION_ID,
        });
        expect(startCook).not.toHaveBeenCalled();
        expect(messages()).toBeUndefined();
      }
    );

    // The handler is loaded inside this test, not in beforeAll. StrykerJS counts
    // a module-level constant (the refusal message) as covered only by the tests
    // that load its module; loaded outside a test, it would count as covered only
    // by suites that load main.ts in a test, and no test here would run against
    // its mutants.
    it('names the refusal: "The device is not registered to the caller."', async () => {
      let handler!: typeof startCookHandler;
      jest.isolateModules(() => {
        const module: typeof import('./start-cook') = require('./start-cook');
        handler = module.startCookHandler;
      });
      const { deps } = authedDeps(fakeRepository(), fakeOwnership({ meatgeek3: 'foreign' }));

      const res = await handler(mockRequest(validBody), mockContext().ctx, deps);

      expect(res.status).toBe(403);
      expect(res.jsonBody).toMatchObject({
        message: 'The device is not registered to the caller.',
      });
    });

    it('foreign and unknown devices get byte-identical responses', async () => {
      const foreign = await startCookHandler(
        mockRequest(validBody),
        mockContext().ctx,
        authedDeps(fakeRepository(), fakeOwnership({ meatgeek3: 'foreign' })).deps
      );
      const unknown = await startCookHandler(
        mockRequest(validBody),
        mockContext().ctx,
        authedDeps(fakeRepository(), fakeOwnership({ meatgeek3: 'unknown' })).deps
      );
      expect(JSON.stringify(foreign)).toBe(JSON.stringify(unknown));
    });

    it('missing principal: 401 before any ownership read', async () => {
      const ownership = fakeOwnership();
      const res = await startCookHandler(mockRequest(validBody), mockContext().ctx, {
        ...authedDeps(fakeRepository(), ownership).deps,
        resolvePrincipal: (): PrincipalResult => ({
          authenticated: false,
          reason: 'principal_header_missing',
        }),
      });
      expect(res.status).toBe(401);
      expect(ownership.calls).toHaveLength(0);
    });

    it('invalid body: 400 before any ownership read', async () => {
      const ownership = fakeOwnership();
      const res = await startCookHandler(
        mockRequest({ ...validBody, name: undefined }),
        mockContext().ctx,
        authedDeps(fakeRepository(), ownership).deps
      );
      expect(res.status).toBe(400);
      expect(ownership.calls).toHaveLength(0);
    });

    it('ownership read failure: sanitized 500, no write, no SignalR output', async () => {
      const repo = fakeRepository();
      const { ctx, messages } = mockContext();
      const res = await startCookHandler(mockRequest(validBody), ctx, {
        ...authedDeps(repo).deps,
        syncDeviceTwin: noTwinSync,
        getDeviceOwnership: async () => {
          throw Object.assign(new Error('request to https://acct.documents.azure.com failed'), {
            code: 503,
          });
        },
      });

      expect(res.status).toBe(500);
      expect(res.jsonBody).toEqual({
        error: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to start cook',
        requestId: INVOCATION_ID,
      });
      expect(JSON.stringify(res)).not.toContain('documents.azure.com');
      expect(repo.writes).toHaveLength(0);
      expect(messages()).toBeUndefined();
    });

    it('a second cook on an owned busy device is still 409 (MG-84 unchanged)', async () => {
      const repo = fakeRepository();
      const { deps } = authedDeps(repo);
      await startCookHandler(mockRequest(validBody), mockContext().ctx, deps);
      const res = await startCookHandler(
        mockRequest({ ...validBody, id: OTHER_COOK_ID }),
        mockContext().ctx,
        deps
      );
      expect(res.status).toBe(409);
    });
  });

  describe('HAR-11 — x-meatgeek-request-charge header', () => {
    function chargeHeader(res: { headers?: unknown }): string | undefined {
      return (res.headers as Record<string, string> | undefined)?.['x-meatgeek-request-charge'];
    }

    function failingDeps(error: unknown): StartCookDeps {
      return {
        ...authedDeps().deps,
        getRepository: () => ({
          startCook: async () => {
            throw error;
          },
        }),
      };
    }

    it('reports the RU charge on a 201 create', async () => {
      const { deps } = authedDeps();
      const res = await startCookHandler(mockRequest(validBody), mockContext().ctx, deps);
      expect(res.status).toBe(201);
      // The ownership read (1) plus the create batch (7.42).
      expect(chargeHeader(res)).toBe('8.42');
    });

    it('reports the RU charge on a 200 replay, a 422 id reuse and a 409 busy device', async () => {
      const { deps } = authedDeps();
      await startCookHandler(mockRequest(validBody), mockContext().ctx, deps);

      const replay = await startCookHandler(mockRequest(validBody), mockContext().ctx, deps);
      const reuse = await startCookHandler(
        mockRequest({ ...validBody, name: 'Different' }),
        mockContext().ctx,
        deps
      );
      const busy = await startCookHandler(
        mockRequest({ ...validBody, id: OTHER_COOK_ID }),
        mockContext().ctx,
        deps
      );

      expect([replay.status, reuse.status, busy.status]).toEqual([200, 422, 409]);
      // Each adds the ownership read (1) to the repository's charge.
      expect(chargeHeader(replay)).toBe('3');
      expect(chargeHeader(reuse)).toBe('3');
      expect(chargeHeader(busy)).toBe('4');
    });

    it('reports the ownership read plus the charge a failing Cosmos call carried on the 500', async () => {
      const cosmosError = Object.assign(new Error('https://acct.documents.azure.com throttled'), {
        code: 429,
        requestCharge: 1.5,
      });
      const res = await startCookHandler(
        mockRequest(validBody),
        mockContext().ctx,
        failingDeps(cosmosError)
      );
      expect(res.status).toBe(500);
      expect(chargeHeader(res)).toBe('2.5');
    });

    it('reports only the ownership read on a 500 whose error reports no charge', async () => {
      const res = await startCookHandler(
        mockRequest(validBody),
        mockContext().ctx,
        failingDeps(new Error('config missing'))
      );
      expect(res.status).toBe(500);
      expect(chargeHeader(res)).toBe('1');
    });

    it('omits the header on a 500 when the ownership read fails without a charge', async () => {
      const res = await startCookHandler(mockRequest(validBody), mockContext().ctx, {
        ...authedDeps().deps,
        syncDeviceTwin: noTwinSync,
        getDeviceOwnership: async () => {
          throw new Error('config missing');
        },
      });
      expect(res.status).toBe(500);
      expect(chargeHeader(res)).toBeUndefined();
    });

    it('reports the ownership read on a 403', async () => {
      const { deps } = authedDeps(fakeRepository(), fakeOwnership({ meatgeek3: 'unknown' }));
      const res = await startCookHandler(mockRequest(validBody), mockContext().ctx, deps);
      expect(res.status).toBe(403);
      expect(chargeHeader(res)).toBe('1');
    });

    it('omits the header when no Cosmos call was made (401, 400)', async () => {
      const unauth = await startCookHandler(mockRequest(validBody), mockContext().ctx, {
        ...authedDeps().deps,
        resolvePrincipal: (): PrincipalResult => ({
          authenticated: false,
          reason: 'principal_header_missing',
        }),
      });
      const invalid = await startCookHandler(
        mockRequest({ ...validBody, id: 'not-a-uuid' }),
        mockContext().ctx,
        authedDeps().deps
      );

      expect([unauth.status, invalid.status]).toEqual([401, 400]);
      expect(chargeHeader(unauth)).toBeUndefined();
      expect(chargeHeader(invalid)).toBeUndefined();
    });
  });

  describe('HAR-66 — the device twin is synced after the write', () => {
    function withTwin(twin: ReturnType<typeof fakeTwinSync>, repo = fakeRepository()) {
      const { deps } = authedDeps(repo);
      return { deps: { ...deps, syncDeviceTwin: twin.sync }, repo };
    }

    it('syncs on 201 with the owner, the device and the request correlation id', async () => {
      const twin = fakeTwinSync();
      const { deps } = withTwin(twin);

      const res = await startCookHandler(
        mockRequest(validBody, 'req-start-1'),
        mockContext().ctx,
        deps
      );

      expect(res.status).toBe(201);
      expect(twin.calls).toEqual([
        { userId: PRINCIPAL_USER_ID, deviceId: 'meatgeek3', correlationId: 'req-start-1' },
      ]);
    });

    it('falls back to the invocation id as the correlation id', async () => {
      const twin = fakeTwinSync();
      await startCookHandler(mockRequest(validBody), mockContext().ctx, withTwin(twin).deps);
      expect(twin.calls[0].correlationId).toBe(INVOCATION_ID);
    });

    it('syncs on a matching replay (200), and emits nothing', async () => {
      const twin = fakeTwinSync();
      const { deps } = withTwin(twin);
      await startCookHandler(mockRequest(validBody), mockContext().ctx, deps);

      const { ctx, messages } = mockContext();
      const replay = await startCookHandler(mockRequest(validBody, 'req-retry'), ctx, deps);

      expect(replay.status).toBe(200);
      expect(messages()).toBeUndefined();
      expect(twin.calls).toHaveLength(2);
      expect(twin.calls[1]).toEqual({
        userId: PRINCIPAL_USER_ID,
        deviceId: 'meatgeek3',
        correlationId: 'req-retry',
      });
    });

    it('makes no twin call on 409 COOK_ALREADY_ACTIVE', async () => {
      const repo = fakeRepository();
      const first = fakeTwinSync();
      await startCookHandler(mockRequest(validBody), mockContext().ctx, withTwin(first, repo).deps);

      const twin = fakeTwinSync();
      const res = await startCookHandler(
        mockRequest({ ...validBody, id: OTHER_COOK_ID }),
        mockContext().ctx,
        withTwin(twin, repo).deps
      );

      expect(res.status).toBe(409);
      expect(twin.calls).toEqual([]);
    });

    it('makes no twin call on 422 COOK_ID_REUSED', async () => {
      const repo = fakeRepository();
      await startCookHandler(
        mockRequest(validBody),
        mockContext().ctx,
        withTwin(fakeTwinSync(), repo).deps
      );

      const twin = fakeTwinSync();
      const res = await startCookHandler(
        mockRequest({ ...validBody, name: 'A different cook' }),
        mockContext().ctx,
        withTwin(twin, repo).deps
      );

      expect(res.status).toBe(422);
      expect(twin.calls).toEqual([]);
    });

    it('makes no twin call on 401', async () => {
      const twin = fakeTwinSync();
      const res = await startCookHandler(mockRequest(validBody), mockContext().ctx, {
        ...withTwin(twin).deps,
        resolvePrincipal: (): PrincipalResult => ({
          authenticated: false,
          reason: 'principal_header_missing',
        }),
      });
      expect(res.status).toBe(401);
      expect(twin.calls).toEqual([]);
    });

    it.each(['foreign', 'unknown'] as const)(
      'makes no twin call on 403 (%s device)',
      async status => {
        const twin = fakeTwinSync();
        const { deps } = authedDeps(fakeRepository(), fakeOwnership({ meatgeek3: status }));
        const res = await startCookHandler(mockRequest(validBody), mockContext().ctx, {
          ...deps,
          syncDeviceTwin: twin.sync,
        });
        expect(res.status).toBe(403);
        expect(twin.calls).toEqual([]);
      }
    );

    it('makes no twin call when the Cosmos write fails', async () => {
      const twin = fakeTwinSync();
      const res = await startCookHandler(mockRequest(validBody), mockContext().ctx, {
        ...withTwin(twin).deps,
        getRepository: () => ({
          startCook: async () => {
            throw Object.assign(new Error('cosmos down'), { statusCode: 503 });
          },
        }),
      });
      expect(res.status).toBe(500);
      expect(twin.calls).toEqual([]);
    });

    it('a sync failure on 201 answers 503 with the cook persisted and cook_started still set', async () => {
      const repo = fakeRepository();
      const twin = fakeTwinSync('iothub_patch_twin_status_403');
      const { ctx, messages } = mockContext();

      const res = await startCookHandler(mockRequest(validBody), ctx, withTwin(twin, repo).deps);

      expect(res.status).toBe(503);
      expect(res.jsonBody).toEqual({
        error: 'DEVICE_TWIN_UPDATE_FAILED',
        message: expect.any(String),
        cookId: COOK_ID,
        reason: 'iothub_patch_twin_status_403',
        requestId: INVOCATION_ID,
      });
      expect(repo.stored.get(COOK_ID)?.status).toBe('active');
      expect(messages()).toHaveLength(1);
      expect(messages()![0].target).toBe('cook_started');
      // RU: ownership read + the write + what the sync spent before failing.
      const headers = res.headers as Record<string, string>;
      expect(headers['x-meatgeek-request-charge']).toBe(String(1 + 7.42 + TWIN_FAILURE_CHARGE));
      expect(headers['X-Request-ID']).toBe(INVOCATION_ID);
    });

    it('a retry of the same request after a failed sync replays and heals the twin', async () => {
      const repo = fakeRepository();
      const failed = await startCookHandler(
        mockRequest(validBody),
        mockContext().ctx,
        withTwin(fakeTwinSync('iothub_get_twin_failed'), repo).deps
      );
      expect(failed.status).toBe(503);

      const twin = fakeTwinSync();
      const { ctx, messages } = mockContext();
      const retry = await startCookHandler(mockRequest(validBody), ctx, withTwin(twin, repo).deps);

      expect(retry.status).toBe(200);
      expect(twin.calls).toHaveLength(1);
      // The replay does not announce the cook a second time.
      expect(messages()).toBeUndefined();
      expect(repo.writes).toHaveLength(1);
    });

    it('a sync failure on a replay answers 503 and emits nothing', async () => {
      const repo = fakeRepository();
      await startCookHandler(
        mockRequest(validBody),
        mockContext().ctx,
        withTwin(fakeTwinSync(), repo).deps
      );

      const { ctx, messages } = mockContext();
      const res = await startCookHandler(
        mockRequest(validBody),
        ctx,
        withTwin(fakeTwinSync('device_twin_sync_contended'), repo).deps
      );

      expect(res.status).toBe(503);
      expect((res.jsonBody as { reason: string }).reason).toBe('device_twin_sync_contended');
      expect(messages()).toBeUndefined();
    });

    it('an unexpected sync error still answers a sanitized 503', async () => {
      const res = await startCookHandler(mockRequest(validBody), mockContext().ctx, {
        ...authedDeps().deps,
        syncDeviceTwin: async () => {
          throw new Error('https://meatgeek-dev-iothub.azure-devices.net/twins/meatgeek3 failed');
        },
      });
      expect(res.status).toBe(503);
      expect((res.jsonBody as { reason: string }).reason).toBe('device_twin_sync_failed');
      expect(JSON.stringify(res)).not.toContain('azure-devices');
    });
  });

  describe('HAR-75 — the body is validated field by field', () => {
    /** A request whose json() behaves like the Functions runtime's: rejects on
     *  a body that is not JSON, resolves `null` for a literal null. */
    function rawRequest(json: () => Promise<unknown>, requestId?: string): HttpRequest {
      const headers = new Map<string, string>();
      if (requestId !== undefined) headers.set('X-Request-ID', requestId);
      return {
        json,
        headers: { get: (k: string) => headers.get(k) ?? null },
        query: { get: () => null },
        params: {},
      } as unknown as HttpRequest;
    }

    async function expect400(request: HttpRequest, message: string | RegExp) {
      const { ctx, messages } = mockContext();
      const ownership = fakeOwnership();
      const { deps, writes } = authedDeps(fakeRepository(), ownership);
      const res = await startCookHandler(request, ctx, deps);
      expect(res.status).toBe(400);
      expect(res.jsonBody).toEqual({
        error: 'VALIDATION_ERROR',
        message: typeof message === 'string' ? message : expect.stringMatching(message),
        requestId: INVOCATION_ID,
      });
      expect(writes).toHaveLength(0);
      expect(ownership.calls).toHaveLength(0);
      expect(messages()).toBeUndefined();
      return res;
    }

    it('400, not 500, when the body is not valid JSON', async () => {
      await expect400(
        rawRequest(async () => {
          throw new SyntaxError('Unexpected token } in JSON at position 1');
        }),
        'Request body must be valid JSON'
      );
    });

    it('400, not 500, when the body is JSON null', async () => {
      await expect400(
        rawRequest(async () => null),
        'Request body must be a JSON object'
      );
    });

    it.each([
      ['an array', [validBody]],
      ['a string', 'brisket'],
      ['a number', 7],
    ])('400 when the body is %s', async (_label, body) => {
      await expect400(
        rawRequest(async () => body),
        'Request body must be a JSON object'
      );
    });

    it.each([
      ['userId', { userId: 'someone-else' }],
      ['status', { status: 'completed' }],
      ['startTime', { startTime: '2020-01-01T00:00:00Z' }],
      ['targetTemp (a typo)', { targetTemp: { grill: 250 } }],
    ])('400 naming an unknown key: %s', async (_label, extra) => {
      const key = Object.keys(extra)[0];
      await expect400(
        mockRequest({ ...validBody, ...extra } as never),
        `${key} is not a start-cook field`
      );
    });

    const FIELD_CASES: Array<[string, Record<string, unknown>, RegExp]> = [
      ['name not a string', { name: 42 }, /^name /],
      ['name blank', { name: '   ' }, /^name /],
      ['name of 101 characters', { name: 'n'.repeat(101) }, /^name /],
      ['deviceId missing', { deviceId: undefined }, /^deviceId /],
      ['deviceId empty', { deviceId: '' }, /^deviceId /],
      ['deviceId not a string', { deviceId: 7 }, /^deviceId /],
      ['id missing', { id: undefined }, /^id /],
      ['id not a UUID', { id: 'cook-123' }, /^id /],
      ['smokerTarget a string', { smokerTarget: '250' }, /^smokerTarget /],
      ['smokerTarget below 0', { smokerTarget: -1 }, /^smokerTarget /],
      ['smokerTarget over 1000', { smokerTarget: 1001 }, /^smokerTarget /],
      ['smokerTarget null', { smokerTarget: null }, /^smokerTarget /],
      ['targetTemps (gone since #362)', { targetTemps: { grill: 250 } }, /^targetTemps /],
      ['meatType (now on each Cut)', { meatType: 'brisket' }, /^meatType /],
      ['notes not a string', { notes: ['a'] }, /^notes /],
      ['notes of 2001 characters', { notes: 'x'.repeat(2001) }, /^notes /],
    ];

    it.each(FIELD_CASES)('400 naming the field when %s', async (_label, patch, message) => {
      const body: Record<string, unknown> = { ...validBody, ...patch };
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete body[key];
      }
      // A JSON round trip, as the runtime would deliver it.
      await expect400(
        rawRequest(async () => JSON.parse(JSON.stringify(body))),
        message
      );
    });

    // #517: every Cut and Milestone rule, with its exact message (the table is
    // shared with the Cut edit, PUT /cooks/{cookId}/targets).
    it.each(CUT_REJECTIONS)('400 when the cuts have %s', async (_label, cuts, message) => {
      await expect400(
        rawRequest(async () => JSON.parse(JSON.stringify({ ...validBody, cuts }))),
        message
      );
    });

    it.each(CUT_ACCEPTED)('accepts cuts with %s', async (_label, cuts) => {
      const { deps, writes } = authedDeps();
      const res = await startCookHandler(
        rawRequest(async () => JSON.parse(JSON.stringify({ ...validBody, cuts }))),
        mockContext().ctx,
        deps
      );
      expect(res.status).toBe(201);
      expect(writes).toHaveLength(1);
    });

    it('accepts every field at its bounds and stores the names trimmed and the Cuts pending', async () => {
      const { ctx } = mockContext();
      const { deps, writes } = authedDeps();
      const body = {
        ...validBody,
        name: ` ${'n'.repeat(100)} `,
        smokerTarget: 1000,
        cuts: [{ ...CUTS[0], name: ' Flat ', meatType: ' pork shoulder ', weight: 1000 }],
        notes: 'x'.repeat(2000),
      };

      const res = await startCookHandler(
        rawRequest(async () => body),
        ctx,
        deps
      );

      expect(res.status).toBe(201);
      expect(writes[0]).toMatchObject({
        name: 'n'.repeat(100),
        targetTemps: { grill: 1000 },
        cuts: [
          {
            ...CUTS[0],
            name: 'Flat',
            meatType: 'pork shoulder',
            weight: 1000,
            milestones: [{ ...CUTS[0].milestones[0], state: 'pending' }],
          },
        ],
        notes: body.notes,
      });
    });

    it('accepts an empty notes string and an empty cuts list', async () => {
      const { deps } = authedDeps();
      const res = await startCookHandler(
        rawRequest(async () => ({ ...validBody, notes: '', cuts: [] })),
        mockContext().ctx,
        deps
      );
      expect(res.status).toBe(201);
    });

    it('accepts every body the live acceptance proofs send', async () => {
      // apps/api/acceptance/proofs: cooks-lifecycle, signalr-isolation and
      // device-twin all start cooks with these fields only.
      const bodies = [
        {
          id: COOK_ID,
          name: 'Acceptance run-1',
          deviceId: 'acceptance-cook-run-1',
          notes: 'Synthetic cook written by the live acceptance suite.',
        },
        {
          id: COOK_ID,
          name: 'Acceptance x',
          deviceId: 'acceptance-unowned-x',
        },
      ];
      for (const body of bodies) {
        const { deps } = authedDeps();
        const res = await startCookHandler(
          rawRequest(async () => body),
          mockContext().ctx,
          deps
        );
        expect(res.status).toBe(201);
      }
    });
  });

  describe("HAR-75 — every response carries X-Request-ID, the caller's when given", () => {
    function requestIdOf(res: { headers?: unknown }): string | undefined {
      return (res.headers as Record<string, string> | undefined)?.['X-Request-ID'];
    }

    function unauthenticated(): StartCookDeps {
      return {
        ...authedDeps().deps,
        resolvePrincipal: (): PrincipalResult => ({
          authenticated: false,
          reason: 'principal_header_missing',
        }),
      };
    }

    function failing(): StartCookDeps {
      return {
        ...authedDeps().deps,
        getRepository: () => ({
          startCook: async () => {
            throw Object.assign(new Error('https://acct.documents.azure.com/ failed'), {
              code: 503,
            });
          },
        }),
      };
    }

    const busyRepo = () => {
      const repo = fakeRepository();
      repo.seedActive({ ...validBody, id: OTHER_COOK_ID, userId: PRINCIPAL_USER_ID } as Cook);
      return repo;
    };

    const CASES: Array<[number, () => HttpRequest | undefined, () => StartCookDeps]> = [
      [201, () => undefined, () => authedDeps().deps],
      [400, () => mockRequest({ ...validBody, id: 'nope' }, 'caller-1'), () => authedDeps().deps],
      [401, () => undefined, unauthenticated],
      [
        403,
        () => undefined,
        () => authedDeps(fakeRepository(), fakeOwnership({ meatgeek3: 'foreign' })).deps,
      ],
      [409, () => undefined, () => authedDeps(busyRepo()).deps],
      [500, () => undefined, failing],
      [
        503,
        () => undefined,
        () => ({
          ...authedDeps().deps,
          syncDeviceTwin: fakeTwinSync('device_twin_sync_failed').sync,
        }),
      ],
    ];

    it.each(CASES)("%i echoes the caller's X-Request-ID", async (status, makeRequest, makeDeps) => {
      const req = makeRequest() ?? mockRequest(validBody, 'caller-1');
      const res = await startCookHandler(req, mockContext().ctx, makeDeps());
      expect(res.status).toBe(status);
      expect(requestIdOf(res)).toBe('caller-1');
    });

    it.each(CASES)('%i falls back to the invocation id', async (status, _makeRequest, makeDeps) => {
      const req =
        status === 400 ? mockRequest({ ...validBody, id: 'nope' }) : mockRequest(validBody);
      const res = await startCookHandler(req, mockContext().ctx, makeDeps());
      expect(res.status).toBe(status);
      expect(requestIdOf(res)).toBe(INVOCATION_ID);
    });

    it('a 400 for invalid JSON carries it too', async () => {
      const headers = new Map([['X-Request-ID', 'caller-2']]);
      const res = await startCookHandler(
        {
          json: async () => {
            throw new SyntaxError('bad');
          },
          headers: { get: (k: string) => headers.get(k) ?? null },
          query: { get: () => null },
          params: {},
        } as unknown as HttpRequest,
        mockContext().ctx,
        authedDeps().deps
      );
      expect(res.status).toBe(400);
      expect(requestIdOf(res)).toBe('caller-2');
    });

    it("cook_started keeps the caller's X-Request-ID as its correlation id, and the body keeps the invocation id", async () => {
      const { ctx, messages } = mockContext();
      const res = await startCookHandler(
        mockRequest(validBody, 'caller-3'),
        ctx,
        authedDeps().deps
      );
      expect(res.status).toBe(201);
      expect(messages()![0].arguments[0].correlation.id).toBe('caller-3');
      const failed = await startCookHandler(
        mockRequest(validBody, 'caller-3'),
        mockContext().ctx,
        failing()
      );
      expect((failed.jsonBody as { requestId: string }).requestId).toBe(INVOCATION_ID);
    });
  });
});
