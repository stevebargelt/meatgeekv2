import type { Cut } from '@meatgeekv2/api-interfaces';

import type { StoredCookDocument } from '../../../shared/cosmos/cooks-repository';
import { activityContentState } from '../cook-activity';
import { cutsForTargets, editProbeTargets, milestoneStateOf } from './cook-milestones';
import { applyMilestoneReadings } from './milestone-rule';
import { at, COOK, Harness, OWNER, phoneToken } from '../targets-harness.testing';

/**
 * #355 — the Milestone rule on the reading stream, with the contract
 * unchanged: Cuts and the rule's state are stored on the cook only, alerts
 * are keyed by Milestone, and the lock screen keeps its per-probe wire shape.
 */

const PHONE = phoneToken(1);

function brisket(): Cut[] {
  return [
    {
      id: 'cut-1',
      name: 'Brisket point',
      meatType: 'beef',
      foodPort: 1,
      milestones: [
        { id: 'wrap', temperature: 165, action: 'Wrap', state: 'pending' },
        { id: 'pull', temperature: 203, action: 'Pull', state: 'pending' },
      ],
    },
  ];
}

function stored(h: Harness): StoredCookDocument {
  return h.container.peek(OWNER, COOK) as unknown as StoredCookDocument;
}

describe('Cuts and Milestones on the reading stream (#355)', () => {
  it('reaches a Milestone on two Readings in a row and alerts it naming the Cook, the Cut, the label and the temperature', async () => {
    const h = new Harness();
    h.startCookWithCuts(brisket());
    await h.registerPhone(PHONE);

    await h.send({ n: 1, food1Temp: 166 });
    expect(h.apple.alerts()).toEqual([]);
    expect(stored(h).milestonesPending).toEqual({ wrap: at(1) });

    await h.send({ n: 2, food1Temp: 167 });
    expect(h.apple.alerts().map(a => [a.title, a.body])).toEqual([
      ['Brisket point reached 165 °F', 'Brisket: Wrap'],
    ]);
    const [cut] = stored(h).cuts ?? [];
    expect(cut.milestones.map(m => [m.id, m.state, m.reachedAt])).toEqual([
      ['wrap', 'reached', at(2)],
      ['pull', 'pending', undefined],
    ]);
    expect(stored(h).milestonesAlerted).toEqual({ wrap: at(2) });
    expect(stored(h).milestonesPending).toBeUndefined();
    // #362: the Cuts are returned with their states; the rule's own fields
    // and the per-probe reach are stored only.
    const { cook } = await h.repository.getCook(stored(h).userId, stored(h).id);
    expect(cook?.cuts?.[0].milestones[0]).toMatchObject({ state: 'reached', reachedAt: at(2) });
    expect(cook).not.toHaveProperty('milestonesAlerted');
    expect(cook).not.toHaveProperty('targetsReached');
    expect((await h.cook()).targetsReached).toEqual({ probe1: { reachedAt: at(2) } });
  });

  it('keeps a reached Milestone reached while the Cut cools, and alerts it once', async () => {
    const h = new Harness();
    h.startCookWithCuts(brisket());
    await h.registerPhone(PHONE);

    await h.send({ n: 1, food1Temp: 166 }, { n: 2, food1Temp: 167 });
    await h.send({ n: 3, food1Temp: 120 }, { n: 4, food1Temp: 166 }, { n: 5, food1Temp: 168 });

    expect(h.apple.titles()).toEqual(['Brisket point reached 165 °F']);
    expect(stored(h).cuts?.[0].milestones[0]).toMatchObject({ state: 'reached', reachedAt: at(2) });
  });

  it('sends nothing for a Reading that arrives after the Cook was stopped', async () => {
    const h = new Harness();
    h.startCookWithCuts(brisket());
    await h.registerPhone(PHONE);
    await h.send({ n: 1, food1Temp: 166 });

    const { cook } = await h.repository.stopCook(OWNER, COOK, at(2));
    const writes = h.container.replaces.length;

    // The device's backlog arrives after the stop and would reach both.
    await h.send({ n: 3, food1Temp: 204 }, { n: 4, food1Temp: 205 });

    expect(h.apple.alerts()).toEqual([]);
    expect(h.container.replaces).toHaveLength(writes);
    expect(await h.cook()).toEqual(cook);
    expect(stored(h).cuts?.[0].milestones.every(m => m.state === 'pending')).toBe(true);
  });

  it('sends Smoker Ready and a Milestone as two kinds of alert', async () => {
    const h = new Harness();
    h.startCookWithCuts(brisket(), { grill: 225 });
    await h.registerPhone(PHONE);

    await h.send(
      { n: 1, smokerTemp: 226, food1Temp: 166 },
      { n: 2, smokerTemp: 227, food1Temp: 167 }
    );

    expect(h.apple.alerts().map(a => [a.title, a.body])).toEqual([
      ['Brisket: Smoker ready at 227 °F', undefined],
      ['Brisket point reached 165 °F', 'Brisket: Wrap'],
    ]);
    expect(stored(h).smokerReadyAlerted).toEqual(at(2));
    expect(stored(h).milestonesAlerted).toEqual({ wrap: at(2) });
  });

  it('carries over a probe a cook stored before #355 had reached and alerted, without alerting it again', async () => {
    const h = new Harness();
    h.container.seed({
      id: COOK,
      userId: OWNER,
      deviceId: 'smoker-a',
      name: 'Brisket',
      status: 'active',
      startTime: at(0),
      targetTemps: { probe1: 203, probe2: 165 },
      targetsReached: { probe1: { reachedAt: at(2) } },
      targetsPending: { probe2: at(2) },
      targetsAlerted: { probe1: at(2) },
    } as never);
    h.container.seedLock(OWNER, 'smoker-a', COOK);
    await h.registerPhone(PHONE);

    await h.send({ n: 3, food1Temp: 204, food2Temp: 170 });

    expect(h.apple.titles()).toEqual(['Food 2 reached 165 °F']);
    expect((await h.cook()).targetsReached).toEqual({
      probe1: { reachedAt: at(2) },
      probe2: { reachedAt: at(3) },
    });
    expect(stored(h).milestonesAlerted).toEqual({ probe1: at(2), probe2: at(3) });
    expect(stored(h).targetsAlerted).toBeUndefined();
    expect(stored(h).targetsPending).toBeUndefined();
  });

  it("carries over a cook stored before #355's watermark, so a redelivered Reading does not count again", async () => {
    const h = new Harness();
    h.container.seed({
      id: COOK,
      userId: OWNER,
      deviceId: 'smoker-a',
      name: 'Brisket',
      status: 'active',
      startTime: at(0),
      targetTemps: { probe1: 160 },
      targetsSeen: { probe1: at(2) },
    } as never);
    h.container.seedLock(OWNER, 'smoker-a', COOK);
    await h.registerPhone(PHONE);

    await h.send({ n: 1, food1Temp: 166 }, { n: 2, food1Temp: 167 });
    expect(h.apple.alerts()).toEqual([]);

    await h.send({ n: 3, food1Temp: 168 }, { n: 4, food1Temp: 169 });
    expect(h.apple.titles()).toEqual(['Food 1 reached 160 °F']);
  });
});

describe('the lock screen filled from the Milestones (#355)', () => {
  const now = new Date(at(10));

  function cookWith(cuts: Cut[]): StoredCookDocument {
    return {
      id: COOK,
      userId: OWNER,
      deviceId: 'smoker-a',
      name: 'Brisket',
      status: 'active',
      startTime: at(0),
      targetTemps: { grill: 225 },
      cuts,
    };
  }

  it("shows each Food Port's next pending Milestone and no reach before one", () => {
    const state = activityContentState(cookWith(brisket()), undefined, 'fahrenheit', now);
    expect(state.targetTemps).toEqual({ grill: 225, probe1: 165 });
    expect(state).not.toHaveProperty('targetsReached');
  });

  it('shows a reached, unacknowledged Milestone as reached and the next one as the target', () => {
    const cuts = brisket();
    cuts[0].milestones[0] = { ...cuts[0].milestones[0], state: 'reached', reachedAt: at(2) };
    const state = activityContentState(cookWith(cuts), undefined, 'fahrenheit', now);
    expect(state.targetTemps).toEqual({ grill: 225, probe1: 203 });
    expect(state.targetsReached).toEqual({ probe1: at(2) });
  });

  it("keeps a Cut's last Milestone as the target once it is reached, so the reach still shows", () => {
    const cuts = brisket();
    cuts[0].milestones = cuts[0].milestones.map((m, i) => ({
      ...m,
      state: 'reached' as const,
      reachedAt: at(2 + i),
    }));
    const state = activityContentState(cookWith(cuts), undefined, 'fahrenheit', now);
    expect(state.targetTemps).toEqual({ grill: 225, probe1: 203 });
    expect(state.targetsReached).toEqual({ probe1: at(3) });
  });

  it('keeps a bridged probe target on the lock screen once it is reached', () => {
    const cook: StoredCookDocument = {
      ...cookWith([]),
      cuts: undefined,
      targetTemps: { grill: 225, probe1: 203 },
      targetsReached: { probe1: { reachedAt: at(2) } },
    };
    const state = activityContentState(cook, undefined, 'fahrenheit', now);
    expect(state.targetTemps).toEqual({ grill: 225, probe1: 203 });
    expect(state.targetsReached).toEqual({ probe1: at(2) });
  });

  it("names each Food Port's Cut (#380)", () => {
    const cuts: Cut[] = [
      ...brisket(),
      { id: 'cut-3', name: 'Pork butt', meatType: 'pork', foodPort: 3, milestones: [] },
    ];
    const state = activityContentState(cookWith(cuts), undefined, 'fahrenheit', now);
    expect(state.cutNames).toEqual({ probe1: 'Brisket point', probe3: 'Pork butt' });
  });

  it('sends no Cut names for a cook with no Cuts (#380)', () => {
    const state = activityContentState(cookWith([]), undefined, 'fahrenheit', now);
    expect(state).not.toHaveProperty('cutNames');
  });

  it('drops an acknowledged Milestone from the reached probes', () => {
    const cuts = brisket();
    cuts[0].milestones[0] = {
      ...cuts[0].milestones[0],
      state: 'acknowledged',
      reachedAt: at(2),
      acknowledgedAt: at(3),
    };
    const state = activityContentState(cookWith(cuts), undefined, 'fahrenheit', now);
    expect(state).not.toHaveProperty('targetsReached');
    expect(state.targetTemps).toEqual({ grill: 225, probe1: 203 });
  });
});

describe('the bridge from probe targets to Cuts (#355)', () => {
  it('makes one Cut per probe target, on its Food Port, with one Milestone', () => {
    expect(cutsForTargets({ grill: 225, probe1: 203, probe3: 160 }, 'brisket')).toEqual([
      {
        id: 'food-port-1',
        name: 'Food 1',
        meatType: 'brisket',
        foodPort: 1,
        milestones: [{ id: 'probe1', temperature: 203, action: 'Target reached' }],
      },
      {
        id: 'food-port-3',
        name: 'Food 3',
        meatType: 'brisket',
        foodPort: 3,
        milestones: [{ id: 'probe3', temperature: 160, action: 'Target reached' }],
      },
    ]);
  });

  it('uses the stored Cuts once a cook has them', () => {
    const cuts = brisket();
    const cook = {
      id: COOK,
      userId: OWNER,
      deviceId: 'smoker-a',
      name: 'Brisket',
      status: 'active',
      startTime: at(0),
      targetTemps: { probe1: 203 },
      cuts,
      milestonesPending: { wrap: at(1) },
    } as StoredCookDocument;
    expect(milestoneStateOf(cook)).toEqual({ cuts, pending: { wrap: at(1) }, seen: {} });
  });

  it('keeps a probe watermark when its target is cleared, and a target set again starts from it', () => {
    const reached = editProbeTargets(
      { cuts: [], pending: {}, seen: {} },
      { probe1: 165 },
      undefined
    );
    const afterReach = applyMilestoneReadings(reached, [
      { timestamp: at(1), food1Temp: 166 },
      { timestamp: at(2), food1Temp: 167 },
    ] as never);
    expect(afterReach.cuts[0].milestones[0].state).toBe('reached');

    const cleared = editProbeTargets(afterReach, {}, undefined);
    expect(cleared).toEqual({ cuts: [], pending: {}, seen: { probe1: at(2) } });

    const again = editProbeTargets(cleared, { probe1: 160 }, undefined);
    expect(again.seen).toEqual({ probe1: at(2) });
    // The event hub redelivers the Readings counted before the clear.
    const redelivered = applyMilestoneReadings(again, [
      { timestamp: at(1), food1Temp: 166 },
      { timestamp: at(2), food1Temp: 167 },
    ] as never);
    expect(redelivered.cuts[0].milestones[0].state).toBe('pending');
  });
});
