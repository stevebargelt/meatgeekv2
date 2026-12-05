import type { Alarm, Cut } from '@meatgeekv2/api-interfaces';

import { CooksRepository, type StoredCookDocument } from '../../../shared/cosmos/cooks-repository';
import { FakeCooksContainer } from '../../../shared/cosmos/fake-cooks-container.testing';
import { COOK_CHANGED } from '../../signalr/envelope';
import { storedCookRules, type ActiveCookEvent } from './active-cook';
import { applyToActiveCook } from './active-cook-write';

/**
 * #760 — the Active Cook write at its interface: an event applied to a stored
 * Cook through the real repository, and whether the Owner is told. The rules'
 * changes are ./active-cook.spec.ts's; the handlers' specs keep one wiring case each.
 */

const OWNER = 'owner-a';
const COOK = 'cook-1';
const DEVICE = 'smoker-a';
const START_MS = Date.UTC(2026, 11, 5, 18, 0, 0);
const at = (seconds: number) => new Date(START_MS + seconds * 1_000).toISOString();
const TARGET = { userId: OWNER, cookId: COOK, correlationId: 'corr-760' };

const OPEN: Alarm = {
  id: 'smokerOutOfRange:1',
  kind: 'smokerOutOfRange',
  raisedAt: at(5),
  temperature: 300,
};
const CUTS: Cut[] = [
  {
    id: 'cut-1',
    name: 'Brisket',
    meatType: 'beef',
    foodPort: 1,
    milestones: [
      { id: 'wrap', temperature: 165, action: 'Wrap', state: 'reached', reachedAt: at(4) },
    ],
  },
];

function world(fields: Record<string, unknown> = {}) {
  const container = new FakeCooksContainer();
  container.seed({
    id: COOK,
    userId: OWNER,
    deviceId: DEVICE,
    name: 'Brisket',
    status: 'active',
    startTime: at(0),
    targetTemps: { grill: 225 },
    cuts: CUTS,
    alarms: [OPEN],
    liveActivityChannelId: 'channel-1',
    ...fields,
  });
  const repository = new CooksRepository(container.asContainer(), storedCookRules);
  return {
    apply: (event: ActiveCookEvent) => applyToActiveCook(TARGET, event, { repository }),
    stored: () => container.peek(OWNER, COOK),
    read: () => repository.getStoredCook(OWNER, COOK),
  };
}

describe('applyToActiveCook (#760)', () => {
  it.each<{
    name: string;
    event: ActiveCookEvent;
    outcome?: 'updated' | 'unchanged';
    announced: boolean;
  }>([
    {
      name: 'Readings that make the Smoker ready',
      event: {
        kind: 'readingsArrived',
        deviceId: DEVICE,
        readings: [1, 2].map(n => ({ deviceId: DEVICE, timestamp: at(10 + n), smokerTemp: 226 })),
        arrivedAt: new Date(at(13)),
      },
      announced: true,
    },
    {
      name: 'Readings that change nothing the Owner sees',
      event: {
        kind: 'readingsArrived',
        deviceId: DEVICE,
        readings: [{ deviceId: DEVICE, timestamp: at(11), smokerTemp: 200 }],
        arrivedAt: new Date(at(12)),
      },
      announced: false,
    },
    {
      name: 'the Device Silent Alarm raised',
      event: {
        kind: 'deviceSilenceChecked',
        at: new Date(at(600)),
        liveWindowMs: 90_000,
        latestReadingAt: undefined,
      },
      announced: true,
    },
    {
      name: 'Smoker Target set',
      event: { kind: 'smokerTargetSet', smokerTarget: 250, at: at(20) },
      announced: true,
    },
    {
      name: 'Smoker Range set',
      event: { kind: 'smokerRangeSet', smokerRange: 10 },
      announced: true,
    },
    {
      name: 'Cuts edited',
      event: { kind: 'cutsEdited', cuts: [], smokerTarget: 225, at: at(20) },
      announced: true,
    },
    {
      name: 'Milestone acknowledged',
      event: { kind: 'milestoneAcknowledged', milestoneId: 'wrap', at: at(20) },
      announced: true,
    },
    {
      name: 'Alarm acknowledged',
      event: { kind: 'alarmAcknowledged', alarmId: OPEN.id, at: at(20) },
      announced: true,
    },
    {
      name: 'Notifications sent',
      event: {
        kind: 'notificationsSent',
        sent: [{ kind: 'smokerOutOfRange', alarmId: OPEN.id }],
        at: new Date(at(20)),
      },
      announced: false,
    },
    {
      name: 'Activity updated (a new channel)',
      event: {
        kind: 'activityUpdated',
        channelId: 'channel-1',
        fields: { liveActivityChannelId: 'channel-2', activityUpdatedAt: at(20) },
      },
      announced: false,
    },
    {
      name: 'Activity restarted',
      event: {
        kind: 'activityRestarted',
        channelId: 'channel-1',
        fields: { activityStartedAt: at(20) },
      },
      announced: false,
    },
    {
      name: 'an event that changes nothing',
      event: { kind: 'smokerRangeSet', smokerRange: 25 },
      outcome: 'unchanged',
      announced: false,
    },
  ])('$name: announced $announced', async ({ event, outcome = 'updated', announced }) => {
    const result = await world().apply(event);
    if (result.outcome !== 'updated' && result.outcome !== 'unchanged') {
      throw new Error(result.outcome);
    }
    expect(result.outcome).toBe(outcome);
    // The Cook as stored after the change, to its Owner, with the caller's correlation id.
    const changed = {
      target: COOK_CHANGED,
      userId: OWNER,
      arguments: [
        expect.objectContaining({
          type: COOK_CHANGED,
          userId: OWNER,
          deviceId: DEVICE,
          cookId: COOK,
          correlation: { id: 'corr-760' },
          payload: result.cook,
        }),
      ],
    };
    expect(result.messages).toEqual(announced ? [changed] : []);
  });

  it.each<{ name: string; event: ActiveCookEvent }>([
    {
      name: 'a Milestone',
      event: { kind: 'milestoneAcknowledged', milestoneId: 'nope', at: at(20) },
    },
    { name: 'an Alarm', event: { kind: 'alarmAcknowledged', alarmId: 'nope', at: at(20) } },
  ])(
    'is unknownTarget, and writes nothing, for $name the Cook does not have',
    async ({ event }) => {
      const w = world();
      const before = w.stored();
      const result = await w.apply(event);
      expect(result).toEqual({ outcome: 'unknownTarget', requestCharge: expect.any(Number) });
      expect(w.stored()).toEqual(before);
    }
  );

  it('is notActive for a stopped Cook, and for one stopped between the read and the write', async () => {
    const stopped = world({ status: 'completed', endTime: at(30) });
    await expect(stopped.apply({ kind: 'smokerRangeSet', smokerRange: 10 })).resolves.toEqual({
      outcome: 'notActive',
      requestCharge: expect.any(Number),
    });

    // The change ran on the running version; the retry found it stopped.
    const running = await world().read();
    const raced = await applyToActiveCook(
      TARGET,
      { kind: 'alarmAcknowledged', alarmId: 'nope', at: at(20) },
      {
        repository: {
          updateActiveCook: async (_userId, _id, change) => {
            if (running !== undefined) change(running);
            return { outcome: 'notActive', requestCharge: 3 };
          },
        },
      }
    );
    expect(raced).toEqual({ outcome: 'notActive', requestCharge: 3 });
  });
});
