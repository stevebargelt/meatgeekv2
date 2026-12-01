import type { Cut, TemperatureReading } from '@meatgeekv2/api-interfaces';

import {
  acknowledgeMilestone,
  applyMilestoneReadings,
  editCuts,
  invalidCuts,
  type CutInput,
  type MilestoneRuleState,
} from './milestone-rule';

const T0 = Date.parse('2026-11-27T12:00:00.000Z');
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();

function reading(seconds: number, temps: Partial<TemperatureReading>): TemperatureReading {
  return { deviceId: 'dev-1', cookId: 'cook-1', timestamp: at(seconds), ...temps };
}

const brisket: CutInput = {
  id: 'cut-brisket',
  name: 'Brisket',
  meatType: 'brisket',
  weight: 12,
  foodPort: 1,
  milestones: [
    { id: 'm-wrap', temperature: 165, action: 'wrap', smokerTarget: 275 },
    { id: 'm-pull', temperature: 203, action: 'pull' },
  ],
};

const ribs: CutInput = {
  id: 'cut-ribs',
  name: 'Ribs',
  meatType: 'pork ribs',
  foodPort: 2,
  milestones: [{ id: 'm-ribs', temperature: 195, action: 'pull' }],
};

function started(cuts: CutInput[] = [brisket, ribs]): MilestoneRuleState {
  return editCuts({ cuts: [], pending: {}, seen: {} }, cuts);
}

function milestone(state: MilestoneRuleState, id: string) {
  const found = state.cuts.flatMap((cut: Cut) => cut.milestones).find(m => m.id === id);
  if (found === undefined) throw new Error(`no milestone ${id}`);
  return found;
}

describe('milestone rule (#294)', () => {
  it('starts every Milestone pending', () => {
    const state = started();
    expect(state.cuts.flatMap(c => c.milestones.map(m => m.state))).toEqual([
      'pending',
      'pending',
      'pending',
    ]);
  });

  describe('reached', () => {
    it('is reached when its Cut’s Food Port reads at or above it on two Readings in a row', () => {
      let state = started();
      state = applyMilestoneReadings(state, [reading(0, { food1Temp: 165 })]);
      expect(milestone(state, 'm-wrap').state).toBe('pending');

      state = applyMilestoneReadings(state, [reading(5, { food1Temp: 166 })]);
      expect(milestone(state, 'm-wrap')).toMatchObject({ state: 'reached', reachedAt: at(5) });
      expect(milestone(state, 'm-pull').state).toBe('pending');
      expect(milestone(state, 'm-ribs').state).toBe('pending');
    });

    it('does not count one spike', () => {
      const state = applyMilestoneReadings(started(), [
        reading(0, { food1Temp: 170 }),
        reading(5, { food1Temp: 160 }),
        reading(10, { food1Temp: 170 }),
      ]);
      expect(milestone(state, 'm-wrap').state).toBe('pending');
    });

    it('reads only its Cut’s Food Port', () => {
      const state = applyMilestoneReadings(started(), [
        reading(0, { food2Temp: 200, smokerTemp: 300 }),
        reading(5, { food2Temp: 200, smokerTemp: 300 }),
      ]);
      expect(milestone(state, 'm-wrap').state).toBe('pending');
      expect(milestone(state, 'm-ribs').state).toBe('reached');
    });

    it('applies Readings oldest first and ignores a Reading delivered again', () => {
      const once = applyMilestoneReadings(started(), [reading(0, { food1Temp: 170 })]);
      const again = applyMilestoneReadings(once, [reading(0, { food1Temp: 170 })]);
      expect(again).toBe(once);
      expect(milestone(again, 'm-wrap').state).toBe('pending');

      const outOfOrder = applyMilestoneReadings(started(), [
        reading(5, { food1Temp: 170 }),
        reading(0, { food1Temp: 170 }),
      ]);
      expect(milestone(outOfOrder, 'm-wrap')).toMatchObject({ state: 'reached', reachedAt: at(5) });
    });

    it('stays reached when the Cut cools; only an edit makes it pending again', () => {
      let state = applyMilestoneReadings(started(), [
        reading(0, { food1Temp: 170 }),
        reading(5, { food1Temp: 170 }),
        reading(10, { food1Temp: 100 }),
      ]);
      expect(milestone(state, 'm-wrap').state).toBe('reached');
      state = applyMilestoneReadings(state, [reading(15, {})]);
      expect(milestone(state, 'm-wrap').state).toBe('reached');
    });

    it('returns the same state when nothing changed', () => {
      const state = started();
      expect(applyMilestoneReadings(state, [reading(0, { food1Temp: 100 })])).toBe(state);
    });
  });

  describe('editing during the Cook', () => {
    function reachedWrap(): MilestoneRuleState {
      return applyMilestoneReadings(started(), [
        reading(0, { food1Temp: 170 }),
        reading(5, { food1Temp: 170 }),
      ]);
    }

    it('keeps the state of a Milestone saved unchanged', () => {
      const state = editCuts(reachedWrap(), [brisket, ribs]);
      expect(milestone(state, 'm-wrap')).toMatchObject({ state: 'reached', reachedAt: at(5) });
    });

    it('returns the same state when every Cut is saved unchanged, and a new one for any change', () => {
      const before = reachedWrap();
      expect(editCuts(before, [brisket, ribs])).toBe(before);
      expect(editCuts(before, [{ ...brisket, name: 'Packer brisket' }, ribs])).not.toBe(before);
      expect(editCuts(before, [ribs, brisket])).not.toBe(before);
      expect(editCuts(before, [brisket])).not.toBe(before);
      expect(
        editCuts(before, [
          {
            ...brisket,
            milestones: [{ ...brisket.milestones[0], action: 'wrap tight' }, brisket.milestones[1]],
          },
          ribs,
        ])
      ).not.toBe(before);
    });

    it('makes a Milestone pending again when its temperature is edited', () => {
      const edited = editCuts(reachedWrap(), [
        {
          ...brisket,
          milestones: [{ ...brisket.milestones[0], temperature: 170 }, brisket.milestones[1]],
        },
        ribs,
      ]);
      const wrap = milestone(edited, 'm-wrap');
      expect(wrap.state).toBe('pending');
      expect(wrap.reachedAt).toBeUndefined();
    });

    it('reaches an edited Milestone the Cut has already passed on the next two Readings, not on one already counted', () => {
      let state = editCuts(reachedWrap(), [
        {
          ...brisket,
          milestones: [{ ...brisket.milestones[0], temperature: 168 }, brisket.milestones[1]],
        },
        ribs,
      ]);
      state = applyMilestoneReadings(state, [reading(5, { food1Temp: 170 })]);
      expect(milestone(state, 'm-wrap').state).toBe('pending');
      state = applyMilestoneReadings(state, [reading(10, { food1Temp: 170 })]);
      expect(milestone(state, 'm-wrap').state).toBe('pending');
      state = applyMilestoneReadings(state, [reading(15, { food1Temp: 170 })]);
      expect(milestone(state, 'm-wrap')).toMatchObject({ state: 'reached', reachedAt: at(15) });
    });

    it('keeps an edit to the action label or Smoker Target from changing the state', () => {
      const edited = editCuts(reachedWrap(), [
        {
          ...brisket,
          milestones: [
            { ...brisket.milestones[0], action: 'wrap in butcher paper', smokerTarget: 285 },
            brisket.milestones[1],
          ],
        },
        ribs,
      ]);
      expect(milestone(edited, 'm-wrap')).toMatchObject({
        state: 'reached',
        action: 'wrap in butcher paper',
        smokerTarget: 285,
      });
    });

    it('makes every Milestone of a Cut pending again when its Food Port is reassigned, and reads the new port', () => {
      let state = editCuts(reachedWrap(), [{ ...brisket, foodPort: 3 }, ribs]);
      expect(milestone(state, 'm-wrap').state).toBe('pending');

      state = applyMilestoneReadings(state, [
        reading(10, { food1Temp: 200, food3Temp: 150 }),
        reading(15, { food1Temp: 200, food3Temp: 150 }),
      ]);
      expect(milestone(state, 'm-wrap').state).toBe('pending');

      state = applyMilestoneReadings(state, [
        reading(20, { food3Temp: 166 }),
        reading(25, { food3Temp: 166 }),
      ]);
      expect(milestone(state, 'm-wrap')).toMatchObject({ state: 'reached', reachedAt: at(25) });
    });

    it('adds and removes Cuts and Milestones', () => {
      const pork: CutInput = {
        id: 'cut-pork',
        name: 'Pork butt',
        meatType: 'pork shoulder',
        foodPort: 4,
        milestones: [{ id: 'm-pork', temperature: 200, action: 'pull' }],
      };
      const state = editCuts(reachedWrap(), [
        { ...brisket, milestones: [brisket.milestones[0]] },
        pork,
      ]);
      expect(state.cuts.map(c => c.id)).toEqual(['cut-brisket', 'cut-pork']);
      expect(milestone(state, 'm-pork').state).toBe('pending');
      expect(() => milestone(state, 'm-pull')).toThrow();
      expect(() => milestone(state, 'm-ribs')).toThrow();
      expect(milestone(state, 'm-wrap').state).toBe('reached');
    });
  });

  describe('acknowledging', () => {
    it('acknowledges a reached Milestone and hands back its Smoker Target to apply', () => {
      const reached = applyMilestoneReadings(started(), [
        reading(0, { food1Temp: 170 }),
        reading(5, { food1Temp: 170 }),
      ]);
      const result = acknowledgeMilestone(reached, 'm-wrap', at(60));
      expect(result).toBeDefined();
      expect(result?.smokerTarget).toBe(275);
      expect(milestone(result!.state, 'm-wrap')).toMatchObject({
        state: 'acknowledged',
        reachedAt: at(5),
        acknowledgedAt: at(60),
      });
    });

    it('hands back no Smoker Target for a Milestone without one', () => {
      const reached = applyMilestoneReadings(started(), [
        reading(0, { food2Temp: 196 }),
        reading(5, { food2Temp: 196 }),
      ]);
      expect(acknowledgeMilestone(reached, 'm-ribs', at(60))?.smokerTarget).toBeUndefined();
    });

    it('refuses a Milestone that is pending, already acknowledged or unknown', () => {
      const state = started();
      expect(acknowledgeMilestone(state, 'm-wrap', at(60))).toBeUndefined();
      expect(acknowledgeMilestone(state, 'nope', at(60))).toBeUndefined();

      const reached = applyMilestoneReadings(state, [
        reading(0, { food1Temp: 170 }),
        reading(5, { food1Temp: 170 }),
      ]);
      const acked = acknowledgeMilestone(reached, 'm-wrap', at(60))!.state;
      expect(acknowledgeMilestone(acked, 'm-wrap', at(70))).toBeUndefined();
    });

    it('keeps an acknowledged Milestone acknowledged across later Readings and unchanged saves', () => {
      const reached = applyMilestoneReadings(started(), [
        reading(0, { food1Temp: 170 }),
        reading(5, { food1Temp: 170 }),
      ]);
      let state = acknowledgeMilestone(reached, 'm-wrap', at(60))!.state;
      state = applyMilestoneReadings(state, [
        reading(65, { food1Temp: 100 }),
        reading(70, { food1Temp: 180 }),
      ]);
      state = editCuts(state, [brisket, ribs]);
      expect(milestone(state, 'm-wrap')).toMatchObject({
        state: 'acknowledged',
        acknowledgedAt: at(60),
      });
    });
  });

  describe('invalidCuts', () => {
    it('accepts Cuts on distinct Food Ports', () => {
      expect(invalidCuts([brisket, ribs])).toBeUndefined();
    });

    // #517: request validation (cook-requests.ts) refuses these two shapes with
    // its own message before it calls invalidCuts, so only a direct call reaches
    // them. Every other rule is tested through both requests, with its message,
    // from ./cut-requests.testing.ts.
    it('refuses Cuts that are not a list, and a Cut without a list of Milestones', () => {
      expect(invalidCuts({} as never)).toBe('Cuts must be a list');
      expect(invalidCuts([{ ...ribs, milestones: undefined as never }])).toBe(
        'Each Cut needs a list of Milestones'
      );
    });

    it('refuses two Cuts on one Food Port', () => {
      expect(invalidCuts([brisket, { ...ribs, foodPort: 1 }])).toMatch(/Food Port 1/);
    });

    it('refuses a Food Port outside 1 to 4, a duplicate id, or a Milestone without a temperature or action', () => {
      expect(invalidCuts([{ ...brisket, foodPort: 5 as never }])).toBeDefined();
      expect(invalidCuts([brisket, { ...ribs, id: brisket.id }])).toBeDefined();
      expect(
        invalidCuts([
          {
            ...ribs,
            milestones: [...ribs.milestones, { id: 'm-ribs', temperature: 190, action: 'x' }],
          },
        ])
      ).toBeDefined();
      expect(
        invalidCuts([
          { ...ribs, milestones: [{ id: 'm', temperature: Number.NaN, action: 'pull' }] },
        ])
      ).toBeDefined();
      expect(
        invalidCuts([{ ...ribs, milestones: [{ id: 'm', temperature: 190, action: '  ' }] }])
      ).toBeDefined();
      expect(invalidCuts([{ ...ribs, name: '' }])).toBeDefined();
    });

    it('refuses a Milestone Smoker Target the Smoker rule would refuse (#295)', () => {
      const withTarget = (smokerTarget: number) => [
        { ...ribs, milestones: [{ id: 'm', temperature: 190, action: 'raise', smokerTarget }] },
      ];
      expect(invalidCuts(withTarget(275))).toBeUndefined();
      expect(invalidCuts(withTarget(-5))).toBe(
        'A Milestone Smoker Target must be above 0 and at most 1000 °F'
      );
      expect(invalidCuts(withTarget(5000))).toBeDefined();
      expect(invalidCuts(withTarget(Number.NaN))).toBe(
        'A Milestone Smoker Target must be a number'
      );
    });

    it('refuses a Food Port that is a string or not a whole number from 1 to 4', () => {
      expect(invalidCuts([{ ...ribs, foodPort: 'toString' as never }])).toBeDefined();
      expect(invalidCuts([{ ...ribs, foodPort: '1' as never }])).toBeDefined();
      expect(invalidCuts([{ ...ribs, foodPort: 1.5 as never }])).toBeDefined();
      expect(invalidCuts([{ ...ribs, foodPort: 0 as never }])).toBeDefined();
    });

    it('refuses Cuts or Milestones that are not lists instead of throwing', () => {
      expect(invalidCuts({} as never)).toBeDefined();
      expect(invalidCuts([{ ...ribs, milestones: undefined as never }])).toBeDefined();
      expect(invalidCuts([{ ...ribs, milestones: [] }])).toBeUndefined();
    });
  });
});
