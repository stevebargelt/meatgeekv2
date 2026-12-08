import { CooksRepository } from '../../shared/cosmos/cooks-repository';
import { broadcastTemperatureHandler } from '../signalr/broadcast-temperature';
import {
  defaultRecordTargetsReachedDeps,
  recordTargetsReachedHandler,
  TargetsNotRecordedError,
  type RecordTargetsReachedDeps,
} from './record-targets-reached';
import {
  at,
  batchOf,
  COOK,
  DEVICE,
  Harness,
  logsOf,
  noopMeter,
  OWNER,
  outputsOf,
} from './targets-harness.testing';
import { phoneToken } from './notifications/fake-apns.testing';
import type { NotifyOutcome, NotifyRequest } from './notifications/notifications';
import { storedCookRules } from './active-cook/active-cook';
import { COOK_CHANGED, signalROutput } from '../signalr/envelope';
import type { ActiveCookEvent } from './active-cook/active-cook';
import {
  defaultLockScreenActivity,
  type LockScreenActivity,
  type LockScreenLogger,
} from './lock-screen/lock-screen-activity';
import { lockScreenPort } from './lock-screen-port.testing';

/**
 * The target rule, driven the way the Functions host drives the Event Hub
 * trigger (see ./targets-harness.testing.ts). The cook is read back through
 * the repository, as GET /cooks/{id} reads it. Time is the readings' own
 * timestamps; nothing reads the wall clock. How a Notification is worded and
 * pushed is ./notifications/notifications.spec.ts; here only the wiring: due,
 * then sent, then recorded.
 */

/** The cook's stored Smoker Ready (#368): stored only, never returned. */
function smokerReadyOf(h: Harness): unknown {
  return (h.container.peek(OWNER, COOK) as Record<string, unknown>)['smokerReady'];
}

describe('recordTargetsReachedHandler', () => {
  it('changes nothing for a reading that arrives after its cook was stopped', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });
    await h.send({ n: 1, food1Temp: 204 });

    const { cook } = await h.repository.stopCook(OWNER, COOK, at(2));
    const writesBefore = h.container.replaces.length;

    // The device's backlog arrives after the stop.
    await h.send({ n: 3, food1Temp: 205 }, { n: 4, food1Temp: 206 });

    expect(h.container.replaces).toHaveLength(writesBefore);
    expect(await h.cook()).toEqual(cook);
    expect((await h.cook()).targetsReached).toBeUndefined();
  });

  it('records the timestamp of the second reading, not the time a late reading arrived', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });

    // The device was offline for an hour and sends its buffered backlog now:
    // the batch arrives long after the readings were taken.
    const { events, context } = batchOf([
      { n: 1, food1Temp: 200 },
      { n: 2, food1Temp: 203 },
      { n: 3, food1Temp: 204 },
    ]);
    const meta = context.triggerMetadata as { enqueuedTimeUtcArray: string[] };
    meta.enqueuedTimeUtcArray = meta.enqueuedTimeUtcArray.map(() => at(720));
    await recordTargetsReachedHandler(events, context, h.deps);

    expect((await h.cook()).targetsReached).toEqual({ probe1: { reachedAt: at(3) } });
  });

  it('holds its state across a restart and a second instance: everything it needs is on the cook', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });

    await h.send({ n: 1, food1Temp: 204 });

    // A different instance: a new repository and handler over the same store,
    // with nothing carried over in memory.
    const other = new CooksRepository(h.container.asContainer(), storedCookRules);
    const { events, context } = batchOf([{ n: 2, food1Temp: 205 }]);
    await recordTargetsReachedHandler(events, context, {
      ...h.deps,
      ownerOf: async () => OWNER,
      getRepository: () => other,
    });

    expect((await h.cook()).targetsReached).toEqual({ probe1: { reachedAt: at(2) } });
  });

  it('does not undo a stop that lands between its read and its write', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });
    await h.send({ n: 1, food1Temp: 204 });

    let stopped = false;
    h.container.beforeReplace = () => {
      if (!stopped) {
        stopped = true;
        // The owner's stop is written first; our replace now carries a stale ETag.
        h.container.seed({ ...h.container.peek(OWNER, COOK), status: 'completed', endTime: at(2) });
      }
    };
    await h.send({ n: 2, food1Temp: 205 });

    const cook = await h.cook();
    expect(cook.status).toBe('completed');
    expect(cook.endTime).toBe(at(2));
    expect(cook.targetsReached).toBeUndefined();
  });

  it('only counts a reading for the cook on the device that sent it', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });

    // Another device of the same owner tags its readings with this cook's id.
    const harness = { ...h.deps, ownerOf: async () => OWNER };
    const { events, context } = batchOf([
      { n: 1, food1Temp: 204, deviceId: 'smoker-b' },
      { n: 2, food1Temp: 205, deviceId: 'smoker-b' },
    ]);
    await recordTargetsReachedHandler(events, context, harness);

    expect((await h.cook()).targetsReached).toBeUndefined();
  });

  describe('which Cook a Reading counts for: the one Active on its Device when it was taken (#586)', () => {
    /** Starts a second cook on the same device, as POST /cooks does, at reading `n`. */
    async function startNext(h: Harness, n: number, targetTemps: Record<string, number>) {
      const started = await h.repository.startCook({
        id: 'cook-2',
        userId: OWNER,
        deviceId: DEVICE,
        name: 'Ribs',
        status: 'active',
        startTime: at(n),
        targetTemps,
      } as never);
      expect(started.outcome).toBe('created');
    }

    it('counts an untagged Reading taken after the start toward a Milestone and Smoker Ready', async () => {
      const h = new Harness();
      h.startCook({ probe1: 203, grill: 225 });

      // The device has not yet read the cook from its twin: no cook id.
      await h.send(
        { n: 1, food1Temp: 204, smokerTemp: 226, cookId: '' },
        { n: 2, food1Temp: 205, smokerTemp: 227, cookId: '' }
      );

      expect((await h.cook()).targetsReached).toEqual({ probe1: { reachedAt: at(2) } });
      expect(smokerReadyOf(h)).toEqual({ state: 'ready', readyAt: at(2), temperature: 227 });
    });

    it('counts a Reading tagged with the stopped Cook, taken after the next one started, for the next one', async () => {
      const h = new Harness();
      h.startCook({ probe1: 203 });
      await h.repository.stopCook(OWNER, COOK, at(2));
      await startNext(h, 5, { probe1: 190, grill: 225 });

      // For a few seconds after each change the device stamps the old cook id.
      await h.send(
        { n: 6, food1Temp: 204, smokerTemp: 226, cookId: COOK },
        { n: 7, food1Temp: 205, smokerTemp: 227, cookId: COOK }
      );

      const next = h.container.peek(OWNER, 'cook-2') as Record<string, unknown>;
      expect(next['targetsReached']).toEqual({ probe1: { reachedAt: at(7) } });
      expect(next['smokerReady']).toEqual({ state: 'ready', readyAt: at(7), temperature: 227 });
      expect((await h.cook()).targetsReached).toBeUndefined();
    });

    it('counts no Reading taken after the stop, though it carries the Cook id', async () => {
      const h = new Harness();
      h.startCook({ probe1: 203 });
      await h.send({ n: 1, food1Temp: 204 });
      await h.repository.stopCook(OWNER, COOK, at(2));
      const writesBefore = h.container.replaces.length;

      await h.send({ n: 3, food1Temp: 205, cookId: COOK }, { n: 4, food1Temp: 206, cookId: COOK });

      expect(h.container.replaces).toHaveLength(writesBefore);
      expect((await h.cook()).targetsReached).toBeUndefined();
    });

    it('counts no Reading taken between a stop and the next start, nor before the start', async () => {
      const h = new Harness();
      h.startCook({ probe1: 203 });
      await h.repository.stopCook(OWNER, COOK, at(2));
      await startNext(h, 10, { probe1: 190 });

      // Taken before cook-2 started, delivered after: they belong to no Cook.
      await h.send(
        { n: 3, food1Temp: 204, cookId: COOK },
        { n: 4, food1Temp: 205, cookId: '' },
        { n: 9, food1Temp: 205, cookId: 'cook-2' }
      );

      expect(h.container.peek(OWNER, 'cook-2')).not.toHaveProperty('milestonesPending');
      expect(h.lockScreen.sent).toEqual([]);
      // The first Reading inside the window is one Reading, not the second of two.
      await h.send({ n: 10, food1Temp: 205 });
      const next = h.container.peek(OWNER, 'cook-2') as Record<string, unknown>;
      expect(next['targetsReached']).toBeUndefined();
      expect(next['milestonesPending']).toEqual({ probe1: at(10) });
    });

    it('counts nothing for a Cook on another Device, though the lock names it', async () => {
      const h = new Harness();
      h.startCook({ probe1: 203 });
      // A lock that should not exist: smoker-b's names this Cook, on smoker-a.
      h.container.seedLock(OWNER, 'smoker-b', COOK);

      const { events, context } = batchOf([
        { n: 1, food1Temp: 204, deviceId: 'smoker-b' },
        { n: 2, food1Temp: 205, deviceId: 'smoker-b' },
      ]);
      await recordTargetsReachedHandler(events, context, { ...h.deps, ownerOf: async () => OWNER });

      expect(h.container.replaces).toHaveLength(0);
      expect(h.lockScreen.sent).toEqual([]);
      expect((await h.cook()).targetsReached).toBeUndefined();
    });

    it('counts a Reading from a Device with no Active Cook for nothing, with one read', async () => {
      const h = new Harness();

      await h.send({ n: 1, food1Temp: 204 }, { n: 2, food1Temp: 205 });

      expect(h.container.reads).toEqual([{ id: `active-device:${DEVICE}`, partitionKey: OWNER }]);
      expect(h.container.replaces).toHaveLength(0);
    });
  });

  it("reads only the device owner, the cook and the owner's phones, never a notification preference", async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });
    const lookups: string[] = [];

    // The deps reach the device owner (a user id, nothing else), the cooks
    // container and the owner's phones. The fake containers serve those
    // documents alone: any query, or any read of a user or device settings
    // document, would show up here.
    const { events, context } = batchOf([
      { n: 1, food1Temp: 204 },
      { n: 2, food1Temp: 205 },
    ]);
    await recordTargetsReachedHandler(events, context, {
      ...h.deps,
      ownerOf: async deviceId => {
        lookups.push(deviceId);
        return OWNER;
      },
    });

    expect(lookups).toEqual([DEVICE]);
    // The device's lock (#586), the rule's read, the alert's record of the
    // reach, then the lock-screen activity's record of its update (#250).
    expect(h.container.reads.map(r => r.id)).toEqual([`active-device:${DEVICE}`, COOK, COOK, COOK]);
    expect(h.usersContainer.calls.map(c => [c.operation, c.id])).toEqual([
      ['read', `push-tokens:${OWNER}`],
    ]);
    expect((await h.cook()).targetsReached).toEqual({ probe1: { reachedAt: at(2) } });
  });

  it('writes the cook only when its state changes or its Device is heard (#297)', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });
    // No lock-screen channel, so only the rule and the alerts write (#250).
    h.lockScreen.createsChannels = false;

    // #297: each batch records when the Device was heard, so a batch that
    // changes no rule writes that alone.
    await h.send({ n: 1, food1Temp: 150 }, { n: 2, food1Temp: 160 });
    expect(h.container.replaces).toHaveLength(1);

    // The reach is written with the batch's arrival, then its alert is
    // recorded: two writes, once. The next batch writes its arrival only.
    await h.send({ n: 3, food1Temp: 204 }, { n: 4, food1Temp: 205 });
    expect(h.container.replaces).toHaveLength(3);
    await h.send({ n: 5, food1Temp: 205 }, { n: 6, food1Temp: 206 });
    expect(h.container.replaces).toHaveLength(4);
  });

  it('never returns the pending reading: the cook carries reached channels only', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });

    await h.send({ n: 1, food1Temp: 204 });

    expect(h.container.peek(OWNER, COOK)).toHaveProperty('milestonesPending', { probe1: at(1) });
    expect(Object.keys(await h.cook())).not.toContain('milestonesPending');
    expect(Object.keys(await h.cook())).not.toContain('targetsPending');
  });

  it('logs one line of counts per batch, with no ids', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });
    const { events, context } = batchOf([
      // Taken before the start: counted for no Cook (#586).
      { n: -1, food1Temp: 150 },
      { n: 1, food1Temp: 204 },
      { n: 2, food1Temp: 205, cookId: '' },
      // Counted for this Cook though the device tagged another (#586).
      { n: 3, food1Temp: 205, cookId: 'cook-9' },
      { n: 4, food1Temp: 205, cookId: 'cook-9' },
      // The owner's other device, with no Active Cook, and a device no one owns.
      { n: 1, food1Temp: 100, deviceId: 'smoker-b' },
      { n: 1, food1Temp: 100, deviceId: 'smoker-x' },
    ]);

    await recordTargetsReachedHandler(events, context, {
      ...h.deps,
      ownerOf: async deviceId => (deviceId === 'smoker-x' ? undefined : OWNER),
    });

    // The channel calls have their own lines (#510), with the cook id.
    const logs = (context as unknown as { logs: string[] }).logs.filter(line =>
      line.startsWith('recordTargetsReached ')
    );
    expect(logs).toEqual([
      'recordTargetsReached cooks=1 updated=1 failed=0 noCook=2 untagged=1 tagMismatch=2' +
        ' skipped=0 unowned=1 lookupFailed=0' +
        ' alertsAccepted=0 alertsUnanswered=0 alertsRefused=0 deadTokens=0 alertsUnconfigured=0' +
        ' activityUpdates=1',
    ]);
    expect(logs.join('\n')).not.toMatch(/smoker|owner|cook-1/);
    // The lock-screen-activity-updates alert's query, in
    // apps/infrastructure/modules/monitoring/main.tf (#598), reads cooks=.
    expect(/\bcooks=(\d+)/.exec(logs[0] ?? '')?.[1]).toBe('1');
  });

  it('#510: logs each lock-screen channel call it makes, with the cook id', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });
    const { events, context } = batchOf([{ n: 1, food1Temp: 204 }]);

    await recordTargetsReachedHandler(events, context, h.deps);

    const calls = (context as unknown as { logs: string[] }).logs.filter(line =>
      line.startsWith('activity channel call op=')
    );
    expect(calls).toEqual([
      expect.stringMatching(
        new RegExp(`^activity channel call op=create cookId=${COOK} status=201 `)
      ),
      expect.stringMatching(
        new RegExp(
          `^activity channel call op=broadcast cookId=${COOK} status=200 event=update priority=5 `
        )
      ),
    ]);
  });

  it('#510: an update whose unit cannot be read is one warning, not silence', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });
    const { events, context } = batchOf([{ n: 1, food1Temp: 204 }]);
    h.activityUnitOf = async () => {
      throw Object.assign(new Error('https://acct.documents.azure.com 503'), {
        code: 'ServiceUnavailable',
      });
    };

    await recordTargetsReachedHandler(events, context, h.deps);

    const logs = (context as unknown as { logs: string[] }).logs;
    expect(logs).toContain(`activity update failed cookId=${COOK} step=unit reason=error`);
    expect(logs.join('\n')).not.toContain('documents.azure.com');
  });

  describe("#734: cook_changed tells the owner's open Cook page a Milestone was reached", () => {
    function startWithWrap(h: Harness): void {
      h.startCookWithCuts([
        {
          id: 'cut-1',
          name: 'Brisket',
          meatType: 'beef',
          foodPort: 1,
          milestones: [{ id: 'wrap', temperature: 140, action: 'Wrap', state: 'pending' }],
        },
      ]);
    }

    it("sends cook_changed with the cook to the cook's owner when a Milestone is reached", async () => {
      const h = new Harness();
      startWithWrap(h);

      const first = await h.send({ n: 1, food1Temp: 150 });
      expect(outputsOf(first)).toEqual([]);
      const second = await h.send({ n: 2, food1Temp: 151 });

      const cook = await h.returnedCook();
      expect(cook.cuts?.[0].milestones[0]).toMatchObject({ state: 'reached', reachedAt: at(2) });
      expect(outputsOf(second)).toEqual([
        {
          binding: signalROutput,
          value: [
            {
              target: COOK_CHANGED,
              userId: OWNER,
              arguments: [
                expect.objectContaining({
                  type: COOK_CHANGED,
                  userId: OWNER,
                  deviceId: DEVICE,
                  cookId: COOK,
                  correlation: { id: 'targets-inv' },
                  payload: cook,
                }),
              ],
            },
          ],
        },
      ]);
    });

    it("the host's retry of a batch that threw sends cook_changed again, since the failed attempt's output is never delivered", async () => {
      const h = new Harness();
      startWithWrap(h);
      await h.registerPhone(phoneToken(1));
      h.apple.answers.set(phoneToken(1), 'no-answer');
      const batch = batchOf([
        { n: 1, food1Temp: 150 },
        { n: 2, food1Temp: 151 },
      ]);
      h.now = new Date(at(2));

      await expect(
        recordTargetsReachedHandler(batch.events, batch.context, h.deps)
      ).rejects.toThrow(TargetsNotRecordedError);
      // The host drops the output of an invocation that throws.
      expect(outputsOf(batch.context)).toHaveLength(1);

      // The host retries the same batch: the Milestone is already reached, so
      // nothing changes, and the retry sends the message the attempt lost.
      h.apple.answers.delete(phoneToken(1));
      const retry = batchOf(
        [
          { n: 1, food1Temp: 150 },
          { n: 2, food1Temp: 151 },
        ],
        1
      );
      await recordTargetsReachedHandler(retry.events, retry.context, h.deps);
      expect(outputsOf(retry.context)).toEqual([
        {
          binding: signalROutput,
          value: [
            {
              target: 'cook_changed',
              userId: OWNER,
              arguments: [expect.objectContaining({ type: 'cook_changed', cookId: COOK })],
            },
          ],
        },
      ]);
      expect(h.apple.alerts()).toHaveLength(2);

      // The same batch handed in as a first attempt changes nothing and sends nothing.
      const again = batchOf([
        { n: 1, food1Temp: 150 },
        { n: 2, food1Temp: 151 },
      ]);
      await recordTargetsReachedHandler(again.events, again.context, h.deps);
      expect(outputsOf(again.context)).toEqual([]);
    });
  });

  it('hands the due Smoker Ready and Milestone to the Notifications module once, and records what was sent', async () => {
    const h = new Harness();
    h.startCookWithCuts([
      {
        id: 'cut-1',
        name: 'Pork butt',
        meatType: 'pork',
        foodPort: 1,
        milestones: [{ id: 'wrap', temperature: 165, action: 'Wrap', state: 'pending' }],
      },
    ]);
    const requests: NotifyRequest[] = [];
    const deps: RecordTargetsReachedDeps = {
      ...h.deps,
      notifyOwner: async request => {
        requests.push(request);
        return h.deps.notifyOwner(request);
      },
    };
    const batch = async (...readings: Parameters<Harness['send']>) => {
      const { events, context } = batchOf(readings);
      await recordTargetsReachedHandler(events, context, deps);
    };
    h.now = new Date(at(2));

    await batch({ n: 1, food1Temp: 166 }, { n: 2, food1Temp: 167 });
    await batch({ n: 3, food1Temp: 168 }, { n: 4, food1Temp: 169 });

    expect(requests).toEqual([
      {
        userId: OWNER,
        deviceId: DEVICE,
        cook: { id: COOK, name: 'Brisket' },
        due: [
          {
            kind: 'milestone',
            milestoneId: 'wrap',
            cutName: 'Pork butt',
            action: 'Wrap',
            reachedAt: at(2),
            temperature: 165,
          },
        ],
      },
    ]);
    expect(h.container.peek(OWNER, COOK)).toHaveProperty('milestonesAlerted', { wrap: at(2) });
  });

  describe('when it fails', () => {
    it.each<{
      name: string;
      outcome: Partial<NotifyOutcome>;
      recordFails?: boolean;
      throws: string | undefined;
    }>([
      {
        name: 'a push left unanswered throws, so the host retries',
        outcome: { unanswered: 1 },
        throws: 'and 1 unanswered Notification(s); the batch will be retried',
      },
      {
        name: 'missing APNs settings do not throw: a retry cannot fix them',
        outcome: { unconfigured: 1 },
        throws: undefined,
      },
      {
        name: 'sent, but its record not written: unanswered, so the retry sends it again',
        outcome: { accepted: 1 },
        recordFails: true,
        throws: 'and 1 unanswered Notification(s); the batch will be retried',
      },
    ])('records nothing not sent: $name', async ({ outcome, recordFails, throws }) => {
      const h = new Harness();
      h.startCook({ probe1: 203 });
      const { events, context } = batchOf([
        { n: 1, food1Temp: 204 },
        { n: 2, food1Temp: 205 },
      ]);
      let readsAfterNotify = 0;
      const run = recordTargetsReachedHandler(events, context, {
        ...h.deps,
        notifyOwner: async request => {
          // The rule's write is done; the next write would record the Notification.
          if (recordFails) {
            h.container.beforeReplace = () => {
              throw new Error('cosmos down');
            };
          }
          readsAfterNotify = h.container.reads.length;
          return {
            sent: recordFails ? [...request.due] : [],
            accepted: 0,
            unanswered: 0,
            refused: 0,
            deadTokens: 0,
            unconfigured: 0,
            ...outcome,
          };
        },
      });

      await (throws === undefined
        ? expect(run).resolves.toBeUndefined()
        : expect(run).rejects.toThrow(throws));
      expect(h.container.peek(OWNER, COOK)['milestonesAlerted']).toBeUndefined();
      // Nothing sent: the cook is not read again to record it. Its one read
      // after the Notifications is the lock screen's.
      if (!recordFails) {
        expect(h.container.reads.slice(readsAfterNotify)).toEqual([
          { id: COOK, partitionKey: OWNER },
        ]);
      }
    });

    it('records every other cook of the batch, then throws with no ids so the host retries', async () => {
      const h = new Harness();
      h.startCook({ probe1: 203 });
      h.container.seed({
        id: 'cook-2',
        userId: 'owner-b',
        deviceId: 'smoker-b',
        name: 'Ribs',
        status: 'active',
        startTime: at(0),
        targetTemps: { probe1: 190 },
      });
      h.container.seedLock('owner-b', 'smoker-b', 'cook-2');
      h.container.beforeReplace = id => {
        if (id === 'cook-2') {
          throw Object.assign(new Error('https://acct.documents.azure.com 503'), { code: 503 });
        }
      };
      const { events, context } = batchOf([
        { n: 1, food1Temp: 204 },
        { n: 1, food1Temp: 195, deviceId: 'smoker-b', cookId: 'cook-2' },
        { n: 2, food1Temp: 205 },
        { n: 2, food1Temp: 196, deviceId: 'smoker-b', cookId: 'cook-2' },
      ]);
      const deps: RecordTargetsReachedDeps = {
        ...h.deps,
        ownerOf: async id => (id === 'smoker-b' ? 'owner-b' : OWNER),
      };

      const run = recordTargetsReachedHandler(events, context, deps);
      await expect(run).rejects.toThrow(TargetsNotRecordedError);
      await run.catch((error: Error) => {
        expect(error.message).not.toMatch(/documents\.azure\.com|smoker|owner|cook-/);
      });
      expect((await h.cook()).targetsReached).toEqual({ probe1: { reachedAt: at(2) } });

      // The retry, once Cosmos is back, records the failed cook from the same batch.
      h.container.beforeReplace = () => undefined;
      await recordTargetsReachedHandler(events, context, deps);
      const cook = h.container.peek('owner-b', 'cook-2') as { targetsReached?: unknown };
      expect(cook.targetsReached).toEqual({ probe1: { reachedAt: at(2) } });
      expect((await h.cook()).targetsReached).toEqual({ probe1: { reachedAt: at(2) } });
    });

    it('throws when the device lock read fails, and the retry counts the batch (#586)', async () => {
      const h = new Harness();
      h.startCook({ probe1: 203 });
      const { events, context } = batchOf([
        { n: 1, food1Temp: 204, cookId: '' },
        { n: 2, food1Temp: 205, cookId: '' },
      ]);
      const failing = Object.create(h.repository) as CooksRepository;
      failing.lockedCookIdOf = async () => {
        throw Object.assign(new Error('https://acct.documents.azure.com 503'), { code: 503 });
      };

      const run = recordTargetsReachedHandler(events, context, {
        ...h.deps,
        getRepository: () => failing,
      });
      await expect(run).rejects.toThrow(TargetsNotRecordedError);
      expect(h.container.replaces).toHaveLength(0);
      expect(logsOf(context)).toContainEqual(
        expect.stringMatching(/^recordTargetsReached cooks=0 updated=0 failed=1 noCook=0 /)
      );

      await recordTargetsReachedHandler(events, context, h.deps);
      expect((await h.cook()).targetsReached).toEqual({ probe1: { reachedAt: at(2) } });
    });

    it('throws when an owner read fails, so the host retries the batch', async () => {
      const h = new Harness();
      h.startCook({ probe1: 203 });
      const { events, context } = batchOf([{ n: 1, food1Temp: 204 }]);

      await expect(
        recordTargetsReachedHandler(events, context, {
          ...h.deps,
          ownerOf: async () => {
            throw new Error('cosmos down');
          },
        })
      ).rejects.toThrow(TargetsNotRecordedError);
    });

    it('leaves the live push of the same batch intact', async () => {
      const h = new Harness();
      h.startCook({ probe1: 203 });
      h.container.beforeReplace = () => {
        throw new Error('cosmos down');
      };
      const pushed: unknown[] = [];
      const { events, context } = batchOf([
        { n: 1, food1Temp: 204 },
        { n: 2, food1Temp: 205 },
      ]);
      (context as unknown as { extraOutputs: unknown }).extraOutputs = {
        set: (_output: unknown, value: unknown) => pushed.push(value),
      };

      // The Functions host runs both registrations on the same events, each on
      // its own consumer group; this is the rule failing beside the push.
      const [push, rule] = await Promise.allSettled([
        broadcastTemperatureHandler(events, context, {
          ownerOf: h.deps.ownerOf,
          now: () => new Date(at(3)),
          meter: noopMeter,
        }),
        recordTargetsReachedHandler(events, context, h.deps),
      ]);

      expect(rule.status).toBe('rejected');
      expect(push.status).toBe('fulfilled');
      expect(pushed).toHaveLength(1);
      expect((pushed[0] as Array<{ userId: string }>).map(m => m.userId)).toEqual([OWNER, OWNER]);
    });
  });
});

describe('#830: the Lock-screen Activity is one `lockScreen` port', () => {
  /** A port whose `update` answers what the test says; every other call is unused here. */
  function fakeLockScreen(update: LockScreenActivity['update']) {
    const loggers: LockScreenLogger[] = [];
    const updates: Array<{ cookId: string; smokerTemp: number | undefined }> = [];
    const lockScreen = (logger: LockScreenLogger): LockScreenActivity => {
      loggers.push(logger);
      return lockScreenPort({
        update: async (cook, reading) => {
          updates.push({ cookId: cook.id, smokerTemp: reading?.smokerTemp });
          return update(cook, reading);
        },
      });
    };
    return { lockScreen, loggers, updates };
  }

  const updated = (fields: {
    liveActivityChannelId?: string;
    activityUpdatedAt: string;
  }): ActiveCookEvent => ({ kind: 'activityUpdated', channelId: undefined, fields });

  it("is given the stored Cook and the batch's newest counted Reading", async () => {
    const h = new Harness();
    h.startCook({ grill: 225 });
    const port = fakeLockScreen(async () => ({}));
    const { events, context } = batchOf([
      { n: 2, smokerTemp: 222 },
      { n: 1, smokerTemp: 221 },
    ]);

    await recordTargetsReachedHandler(events, context, { ...h.deps, lockScreen: port.lockScreen });

    expect(port.updates).toEqual([{ cookId: COOK, smokerTemp: 222 }]);
  });

  it('records the returned event as returned, and counts the update sent', async () => {
    const h = new Harness();
    h.startCook({ grill: 225 });
    const port = fakeLockScreen(async () => ({
      sent: 5,
      event: updated({ liveActivityChannelId: 'channel-port', activityUpdatedAt: at(1) }),
    }));
    const { events, context } = batchOf([{ n: 1, smokerTemp: 221 }]);

    await recordTargetsReachedHandler(events, context, { ...h.deps, lockScreen: port.lockScreen });

    expect(h.container.peek(OWNER, COOK)).toMatchObject({
      liveActivityChannelId: 'channel-port',
      activityUpdatedAt: at(1),
    });
    expect(logsOf(context).join('\n')).toContain(' activityUpdates=1');
  });

  it('records nothing when no event comes back', async () => {
    const h = new Harness();
    h.startCook({ grill: 225 });
    const port = fakeLockScreen(async () => ({ sent: 5 }));
    const { events, context } = batchOf([{ n: 1, smokerTemp: 221 }]);
    const before = { ...h.container.peek(OWNER, COOK) };

    await recordTargetsReachedHandler(events, context, { ...h.deps, lockScreen: port.lockScreen });

    const after = h.container.peek(OWNER, COOK);
    for (const field of ['liveActivityChannelId', 'activityUpdatedAt', 'activityState']) {
      expect(after[field]).toBe(before[field]);
      expect(after[field]).toBeUndefined();
    }
  });

  it.each([
    [
      'its update rejects',
      () =>
        fakeLockScreen(async () => {
          throw new Error('https://acct.documents.azure.com boom');
        }).lockScreen,
    ],
    [
      'it cannot be built',
      () => (): LockScreenActivity => {
        throw new Error('https://acct.documents.azure.com boom');
      },
    ],
  ])('a lockScreen failure never fails the handler (%s): one warning', async (_name, port) => {
    const h = new Harness();
    h.startCook({ grill: 225 });
    const { events, context } = batchOf([{ n: 1, smokerTemp: 221 }]);

    await expect(
      recordTargetsReachedHandler(events, context, { ...h.deps, lockScreen: port() })
    ).resolves.toBeUndefined();

    expect(logsOf(context)).toContain(`activity update failed cookId=${COOK} reason=error`);
    expect(logsOf(context).join('\n')).not.toContain('documents.azure.com');
    expect(logsOf(context).join('\n')).toContain(' activityUpdates=0');
  });

  it('a write of the returned event that fails is the step=write warning, and never fails the handler', async () => {
    const h = new Harness();
    h.startCook({ grill: 225 });
    const port = fakeLockScreen(async () => ({
      sent: 5,
      event: updated({ activityUpdatedAt: at(1) }),
    }));
    const { events, context } = batchOf([{ n: 1, smokerTemp: 221 }]);
    const write = h.repository.updateActiveCook.bind(h.repository);
    let writes = 0;
    jest.spyOn(h.repository, 'updateActiveCook').mockImplementation((...args) => {
      writes += 1;
      // The first write is the Readings' rule write; the second is the event.
      if (writes > 1) return Promise.reject(new Error('https://acct.documents.azure.com 503'));
      return write(...args);
    });

    await expect(
      recordTargetsReachedHandler(events, context, {
        ...h.deps,
        lockScreen: port.lockScreen,
      })
    ).resolves.toBeUndefined();

    expect(logsOf(context)).toContain(
      `activity update failed cookId=${COOK} step=write reason=error`
    );
  });

  it("passes the invocation's logger", async () => {
    const h = new Harness();
    h.startCook({ grill: 225 });
    const port = fakeLockScreen(async () => ({}));
    const { events, context } = batchOf([{ n: 1, smokerTemp: 221 }]);

    await recordTargetsReachedHandler(events, context, { ...h.deps, lockScreen: port.lockScreen });
    port.loggers[0].warn('from the module: warn');
    port.loggers[0].log('from the module: log');

    expect(logsOf(context)).toEqual(
      expect.arrayContaining(['from the module: warn', 'from the module: log'])
    );
  });

  it('defaults to `defaultLockScreenActivity`', () => {
    expect(defaultRecordTargetsReachedDeps.lockScreen).toBe(defaultLockScreenActivity);
  });
});
