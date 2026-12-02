import { CooksRepository } from '../../shared/cosmos/cooks-repository';
import { broadcastTemperatureHandler } from '../signalr/broadcast-temperature';
import {
  readingsOfCook,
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
} from './targets-harness.testing';

/**
 * The target rule, driven the way the Functions host drives the Event Hub
 * trigger (see ./targets-harness.testing.ts). The cook is read back through
 * the repository, as GET /cooks/{id} reads it. Time is the readings' own
 * timestamps; nothing reads the wall clock. The alerts the rule sends are in
 * ./target-alerts.spec.ts.
 */

/** The cook's stored Smoker Ready (#368): stored only, never returned. */
function smokerReadyOf(h: Harness): unknown {
  return (h.container.peek(OWNER, COOK) as Record<string, unknown>)['smokerReady'];
}

describe('recordTargetsReachedHandler', () => {
  it('records a probe as reached at the second of two readings in a row at or above its target', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });

    await h.send({ n: 1, food1Temp: 203 }, { n: 2, food1Temp: 204 });

    expect((await h.cook()).targetsReached).toEqual({ probe1: { reachedAt: at(2) } });
  });

  it('does not count one reading at the target: a single spike is not reached', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });

    await h.send({ n: 1, food1Temp: 190 }, { n: 2, food1Temp: 260 }, { n: 3, food1Temp: 191 });
    await h.send({ n: 4, food1Temp: 204 });

    expect((await h.cook()).targetsReached).toBeUndefined();
  });

  it('counts two readings in a row that fall in different batches', async () => {
    const h = new Harness();
    h.startCook({ grill: 225 });

    await h.send({ n: 1, smokerTemp: 226 });
    await h.send({ n: 2, smokerTemp: 227 });

    expect(smokerReadyOf(h)).toEqual({ state: 'ready', readyAt: at(2), temperature: 227 });
  });

  it('keeps a channel reached, with its first time, while it hovers at the target or dips less than 15 °F', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });

    await h.send({ n: 1, food1Temp: 203 }, { n: 2, food1Temp: 203 });
    await h.send({ n: 3, food1Temp: 202 }, { n: 4, food1Temp: 189 }, { n: 5, food1Temp: 204 });
    await h.send({ n: 6, food1Temp: 205 }, { n: 7, food1Temp: 206 });

    expect((await h.cook()).targetsReached).toEqual({ probe1: { reachedAt: at(2) } });
  });

  it('keeps a reached probe reached while it cools: no re-arm by falling (#294)', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203, probe2: 165 });

    await h.send(
      { n: 1, food1Temp: 203, food2Temp: 170 },
      { n: 2, food1Temp: 204, food2Temp: 171 }
    );
    expect((await h.cook()).targetsReached).toEqual({
      probe1: { reachedAt: at(2) },
      probe2: { reachedAt: at(2) },
    });

    // The Cut cools (or the probe is pulled): a reached Milestone stays
    // reached (#294). Moving the probe to other meat is an edit of the Cut.
    await h.send({ n: 3, food1Temp: 150, food2Temp: 171 });
    await h.send({ n: 40, food1Temp: 203 }, { n: 41, food1Temp: 203.5 });
    expect((await h.cook()).targetsReached).toEqual({
      probe1: { reachedAt: at(2) },
      probe2: { reachedAt: at(2) },
    });
  });

  it('keeps the Smoker ready for its Smoker Target when the lid is lifted (#368)', async () => {
    const h = new Harness();
    h.startCook({ grill: 225 });

    await h.send({ n: 1, smokerTemp: 230 }, { n: 2, smokerTemp: 231 });
    // The lid is lifted: the chamber falls out of the range, then recovers.
    await h.send({ n: 3, smokerTemp: 150 }, { n: 4, smokerTemp: 120 });
    await h.send({ n: 5, smokerTemp: 226 }, { n: 6, smokerTemp: 227 });

    expect(smokerReadyOf(h)).toEqual({ state: 'ready', readyAt: at(2), temperature: 231 });
    expect((await h.cook()).targetsReached).toBeUndefined();
  });

  it('makes the Smoker ready only on two Readings in a row inside the Smoker Range (#368)', async () => {
    const h = new Harness();
    h.startCook({ grill: 225 });

    // Above the range (225 ± 25) counts as outside, as below does.
    await h.send({ n: 1, smokerTemp: 240 }, { n: 2, smokerTemp: 260 }, { n: 3, smokerTemp: 245 });
    await h.send({ n: 4, smokerTemp: 190 });
    expect(smokerReadyOf(h)).toEqual({ state: 'pending' });

    // A Reading without the Smoker Probe neither counts nor breaks the run.
    await h.send({ n: 5, smokerTemp: 200 }, { n: 6, food1Temp: 100 });
    expect(smokerReadyOf(h)).toEqual({ state: 'pending' });
    await h.send({ n: 7, smokerTemp: 210 });
    expect(smokerReadyOf(h)).toEqual({ state: 'ready', readyAt: at(7), temperature: 210 });
  });

  it('raises Smoker out of Range after 2 minutes out, and the stop clears it (#296)', async () => {
    const h = new Harness();
    h.startCook({ grill: 225 });
    const alarmsOf = () => (h.container.peek(OWNER, COOK) as Record<string, unknown>)['alarms'];

    await h.send({ n: 1, smokerTemp: 230 }, { n: 2, smokerTemp: 231 });
    // Out from reading 3; reading 26 is 1:55 later, reading 27 is 2:00 later.
    const out = Array.from({ length: 24 }, (_, i) => ({ n: 3 + i, smokerTemp: 300 }));
    await h.send(...out);
    expect(alarmsOf()).toBeUndefined();
    await h.send({ n: 27, smokerTemp: 301 });
    expect(alarmsOf()).toEqual([
      {
        id: `smokerOutOfRange:${at(27)}`,
        kind: 'smokerOutOfRange',
        raisedAt: at(27),
        temperature: 301,
      },
    ]);

    await h.repository.stopCook(OWNER, COOK, at(30));
    expect(alarmsOf()).toEqual([
      expect.objectContaining({ raisedAt: at(27), clearedAt: at(30) }),
    ]);
  });

  it('does not count a redelivered Reading twice for Smoker Ready (#368)', async () => {
    const h = new Harness();
    h.startCook({ grill: 225 });

    await h.send({ n: 1, smokerTemp: 226 });
    await h.send({ n: 1, smokerTemp: 226 });
    expect(smokerReadyOf(h)).toEqual({ state: 'pending' });
  });

  it('never makes the Smoker ready for a cook with no Smoker Target, but keeps the newest Reading seen', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });

    await h.send({ n: 1, smokerTemp: 225 }, { n: 2, smokerTemp: 225 });

    expect(smokerReadyOf(h)).toEqual({ state: 'pending' });
    expect((h.container.peek(OWNER, COOK) as Record<string, unknown>)['smokerReadyStored']).toEqual(
      { seen: at(2) }
    );
  });

  it('reaches a target already met when the cook starts under the same rule', async () => {
    const h = new Harness();
    h.startCook({ grill: 240, probe1: 50 });

    await h.send({ n: 1, smokerTemp: 240, food1Temp: 60 });
    expect((await h.cook()).targetsReached).toBeUndefined();
    expect(smokerReadyOf(h)).toEqual({ state: 'pending' });

    await h.send({ n: 2, smokerTemp: 241, food1Temp: 61 });
    expect((await h.cook()).targetsReached).toEqual({ probe1: { reachedAt: at(2) } });
    expect(smokerReadyOf(h)).toEqual({ state: 'ready', readyAt: at(2), temperature: 241 });
  });

  it('never reaches a channel with no reading and leaves its state unchanged', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203, probe2: 160 });

    // probe2 is unplugged for the first readings, then plugged back in.
    await h.send({ n: 1, food1Temp: 204 }, { n: 2, food1Temp: 205 });
    expect((await h.cook()).targetsReached).toEqual({ probe1: { reachedAt: at(2) } });

    await h.send({ n: 3, food2Temp: 161 });
    // A reading without probe2 changes nothing for it, pending included.
    await h.send({ n: 4, food1Temp: 205 });
    await h.send({ n: 5, food2Temp: 162 });
    expect((await h.cook()).targetsReached).toEqual({
      probe1: { reachedAt: at(2) },
      probe2: { reachedAt: at(5) },
    });
  });

  it('never reaches a channel that has no target', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });

    await h.send(
      { n: 1, smokerTemp: 900, food2Temp: 900 },
      { n: 2, smokerTemp: 900, food2Temp: 900 }
    );

    expect((await h.cook()).targetsReached).toBeUndefined();
  });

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

  it('applies the readings of a batch in timestamp order', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });

    await h.send({ n: 3, food1Temp: 204 }, { n: 1, food1Temp: 150 }, { n: 2, food1Temp: 203 });

    expect((await h.cook()).targetsReached).toEqual({ probe1: { reachedAt: at(3) } });
  });

  it('does not count a reading the event hub delivers twice as two readings', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });

    await h.send({ n: 1, food1Temp: 204 });
    // The host retries the same batch.
    await h.send({ n: 1, food1Temp: 204 });
    expect((await h.cook()).targetsReached).toBeUndefined();

    await h.send({ n: 2, food1Temp: 204 });
    await h.send({ n: 1, food1Temp: 204 }, { n: 2, food1Temp: 204 });
    expect((await h.cook()).targetsReached).toEqual({ probe1: { reachedAt: at(2) } });
  });

  it('does not re-arm a probe on a reading older than its reach', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });

    await h.send({ n: 2, food1Temp: 204 }, { n: 3, food1Temp: 205 });
    // A batch from before the reach is delivered again: the probe was cold then.
    await h.send({ n: 1, food1Temp: 150 });

    expect((await h.cook()).targetsReached).toEqual({ probe1: { reachedAt: at(3) } });
  });

  it('holds its state across a restart and a second instance: everything it needs is on the cook', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });

    await h.send({ n: 1, food1Temp: 204 });

    // A different instance: a new repository and handler over the same store,
    // with nothing carried over in memory.
    const other = new CooksRepository(h.container.asContainer());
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

  describe('readingsOfCook (#586)', () => {
    const reading = (n: number, cookId?: string) => ({ timestamp: at(n), cookId });

    it('keeps the Readings taken inside [startTime, endTime), whatever their tag', () => {
      const cook = { startTime: at(2), endTime: at(4) };
      const readings = [reading(1, COOK), reading(2), reading(3, 'other'), reading(4, COOK)];

      expect(readingsOfCook(cook, readings as never)).toEqual([reading(2), reading(3, 'other')]);
    });

    it('keeps every Reading from the start on while the Cook is Active', () => {
      const readings = [reading(1, COOK), reading(2), reading(900)];

      expect(readingsOfCook({ startTime: at(2) }, readings as never)).toEqual([
        reading(2),
        reading(900),
      ]);
    });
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

      expect(h.container.reads).toEqual([
        { id: `active-device:${DEVICE}`, partitionKey: OWNER },
      ]);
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

  it('raises Food Probe Lost for a Food Port with a Cut that sends nothing for 30 s, and clears it (#298)', async () => {
    const h = new Harness();
    h.startCookWithCuts([
      { id: 'cut-butt', name: 'Pork butt', meatType: 'pork', foodPort: 1, milestones: [] },
    ]);
    // Reading 0 to reading 5 is 25 s; reading 6 is 30 s. Food Port 2 has no Cut.
    for (let n = 0; n <= 5; n += 1) await h.send({ n, smokerTemp: 225 });
    expect((await h.cook()).alarms).toBeUndefined();

    await h.send({ n: 6, smokerTemp: 225 });
    expect((await h.cook()).alarms).toEqual([
      {
        id: `foodProbeLost:1:${at(6)}`,
        kind: 'foodProbeLost',
        raisedAt: at(6),
        foodPort: 1,
        cutId: 'cut-butt',
      },
    ]);

    await h.send({ n: 7, smokerTemp: 225, food1Temp: 150 }, { n: 8, smokerTemp: 225, food1Temp: 151 });
    expect((await h.cook()).alarms?.[0].clearedAt).toBe(at(8));
  });

  it('writes the cook only when its state changes', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });
    // No lock-screen channel, so only the rule and the alerts write (#250).
    h.lockScreen.createsChannels = false;

    await h.send({ n: 1, food1Temp: 150 }, { n: 2, food1Temp: 160 });
    expect(h.container.replaces).toHaveLength(0);

    // The reach is written, then its alert is recorded: two writes, once.
    await h.send({ n: 3, food1Temp: 204 }, { n: 4, food1Temp: 205 });
    await h.send({ n: 5, food1Temp: 205 }, { n: 6, food1Temp: 206 });
    expect(h.container.replaces).toHaveLength(2);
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
      expect.stringMatching(new RegExp(`^activity channel call op=create cookId=${COOK} status=201 `)),
      expect.stringMatching(
        new RegExp(`^activity channel call op=broadcast cookId=${COOK} status=200 event=update priority=5 `)
      ),
    ]);
  });

  it('#510: an update whose unit cannot be read is one warning, not silence', async () => {
    const h = new Harness();
    h.startCook({ probe1: 203 });
    const { events, context } = batchOf([{ n: 1, food1Temp: 204 }]);

    await recordTargetsReachedHandler(events, context, {
      ...h.deps,
      temperatureUnitOf: async () => {
        throw Object.assign(new Error('https://acct.documents.azure.com 503'), { code: 'ServiceUnavailable' });
      },
    });

    const logs = (context as unknown as { logs: string[] }).logs;
    expect(logs).toContain(`activity update failed cookId=${COOK} step=unit reason=error`);
    expect(logs.join('\n')).not.toContain('documents.azure.com');
  });

  describe('when it fails', () => {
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
