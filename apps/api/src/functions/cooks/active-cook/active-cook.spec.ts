import type { Cut, TemperatureReading } from '@meatgeekv2/api-interfaces';

import type { StoredCookDocument } from '../../../shared/cosmos/cooks-repository';
import { ALARM_REPEAT_MS } from './alarm-rule';
import { ACTIVITY_RESTART_AFTER_MS } from '../lock-screen/cook-activity-restart';
import {
  activityCutsOf,
  activityRestartDue,
  alarmsDue,
  changeOn,
  cutsOf,
  namesUnknownTarget,
  ownerSeesChange,
  readingsOfCook,
  smokerReadyAndMilestonesDue,
  startedFields,
  storedCookRules,
  type ActiveCookEvent,
  type DueNotification,
} from './active-cook';

/**
 * The Active Cook module at its interface (#666): a stored Cook and an event
 * in, the fields `updateActiveCook` writes (or no write) out; a stored Cook in,
 * the timer functions' answers out. The rules behind it keep their own specs
 * (./smoker-rule.spec.ts, ./milestone-rule.spec.ts, ./alarm-rule.spec.ts);
 * the handlers' specs keep the wiring.
 */

const DEVICE = 'smoker-a';
const START_MS = Date.UTC(2026, 10, 25, 18, 0, 0);
/** #297: when every batch in these specs reaches the API (server clock). */
const ARRIVED = new Date(START_MS + 60_000);

/** Reading n is stamped 5 s after reading n-1, as the device sends them. */
function at(n: number): string {
  return new Date(START_MS + n * 5_000).toISOString();
}

type Temps = Pick<TemperatureReading, 'smokerTemp' | 'food1Temp' | 'food2Temp'>;
type Batch = ReadonlyArray<Temps & { readonly n: number; readonly deviceId?: string }>;

function readingsOf(batch: Batch): TemperatureReading[] {
  return batch.map(({ n, deviceId, ...temps }) => ({
    deviceId: deviceId ?? DEVICE,
    timestamp: at(n),
    ...temps,
  }));
}

function stored(fields: Partial<StoredCookDocument> = {}): StoredCookDocument {
  return {
    id: 'cook-1',
    userId: 'owner-a',
    deviceId: DEVICE,
    name: 'Brisket',
    meatType: 'brisket',
    status: 'active',
    startTime: at(0),
    targetTemps: {},
    ...fields,
  } as StoredCookDocument;
}

/**
 * Applies each batch as one Readings arrived event, the way `updateActiveCook`
 * does (`{ ...stored, ...fields }`), through JSON as Cosmos stores it.
 * `writes` counts the events that produced fields.
 */
function afterBatches(
  cook: StoredCookDocument,
  batches: readonly Batch[]
): { cook: Record<string, unknown>; writes: number } {
  let current = cook;
  let writes = 0;
  for (const batch of batches) {
    const fields = changeOn({
      kind: 'readingsArrived',
      deviceId: batch[0]?.deviceId ?? DEVICE,
      readings: readingsOf(batch),
      arrivedAt: ARRIVED,
    })(current);
    if (fields === undefined) continue;
    writes += 1;
    current = JSON.parse(JSON.stringify({ ...current, ...fields })) as StoredCookDocument;
  }
  return { cook: current as unknown as Record<string, unknown>, writes };
}

const BUTT: Cut = {
  id: 'cut-butt',
  name: 'Pork butt',
  meatType: 'pork',
  foodPort: 1,
  milestones: [],
};

/** 24 Readings outside the Smoker Range, from reading 3 (1:55 out by reading 26). */
const OUT_OF_RANGE: Batch = Array.from({ length: 24 }, (_, i) => ({ n: 3 + i, smokerTemp: 300 }));

describe('Active Cook: Readings arrived', () => {
  it.each<{
    name: string;
    cook: Partial<StoredCookDocument>;
    batches: Batch[];
    expected: Record<string, unknown>;
    writes?: number;
  }>([
    {
      name: 'records a probe as reached at the second of two readings in a row at or above its target',
      cook: { targetTemps: { probe1: 203 } },
      batches: [
        [
          { n: 1, food1Temp: 203 },
          { n: 2, food1Temp: 204 },
        ],
      ],
      expected: { targetsReached: { probe1: { reachedAt: at(2) } } },
    },
    {
      name: 'does not count one reading at the target: a single spike is not reached',
      cook: { targetTemps: { probe1: 203 } },
      batches: [
        [
          { n: 1, food1Temp: 190 },
          { n: 2, food1Temp: 260 },
          { n: 3, food1Temp: 191 },
        ],
        [{ n: 4, food1Temp: 204 }],
      ],
      expected: { targetsReached: undefined, milestonesPending: { probe1: at(4) } },
    },
    {
      name: 'counts two readings in a row that fall in different events',
      cook: { targetTemps: { grill: 225 } },
      batches: [[{ n: 1, smokerTemp: 226 }], [{ n: 2, smokerTemp: 227 }]],
      expected: { smokerReady: { state: 'ready', readyAt: at(2), temperature: 227 } },
    },
    {
      name: 'keeps a channel reached, with its first time, while it hovers at the target or dips less than 15 °F',
      cook: { targetTemps: { probe1: 203 } },
      batches: [
        [
          { n: 1, food1Temp: 203 },
          { n: 2, food1Temp: 203 },
        ],
        [
          { n: 3, food1Temp: 202 },
          { n: 4, food1Temp: 189 },
          { n: 5, food1Temp: 204 },
        ],
        [
          { n: 6, food1Temp: 205 },
          { n: 7, food1Temp: 206 },
        ],
      ],
      expected: { targetsReached: { probe1: { reachedAt: at(2) } } },
    },
    {
      name: 'keeps a reached probe reached while it cools: no re-arm by falling (#294)',
      cook: { targetTemps: { probe1: 203, probe2: 165 } },
      batches: [
        [
          { n: 1, food1Temp: 203, food2Temp: 170 },
          { n: 2, food1Temp: 204, food2Temp: 171 },
        ],
        [{ n: 3, food1Temp: 150, food2Temp: 171 }],
        [
          { n: 40, food1Temp: 203 },
          { n: 41, food1Temp: 203.5 },
        ],
      ],
      expected: {
        targetsReached: { probe1: { reachedAt: at(2) }, probe2: { reachedAt: at(2) } },
      },
    },
    {
      name: 'keeps the Smoker ready for its Smoker Target when the lid is lifted (#368)',
      cook: { targetTemps: { grill: 225 } },
      batches: [
        [
          { n: 1, smokerTemp: 230 },
          { n: 2, smokerTemp: 231 },
        ],
        [
          { n: 3, smokerTemp: 150 },
          { n: 4, smokerTemp: 120 },
        ],
        [
          { n: 5, smokerTemp: 226 },
          { n: 6, smokerTemp: 227 },
        ],
      ],
      expected: {
        smokerReady: { state: 'ready', readyAt: at(2), temperature: 231 },
        targetsReached: undefined,
      },
    },
    {
      name: 'keeps the Smoker pending above and below the Smoker Range (225 ± 25)',
      cook: { targetTemps: { grill: 225 } },
      batches: [
        [
          { n: 1, smokerTemp: 240 },
          { n: 2, smokerTemp: 260 },
          { n: 3, smokerTemp: 245 },
        ],
        [{ n: 4, smokerTemp: 190 }],
      ],
      expected: { smokerReady: { state: 'pending' } },
    },
    {
      name: 'makes the Smoker ready on two Readings in range, across one without the Smoker Probe (#368)',
      cook: { targetTemps: { grill: 225 } },
      batches: [
        [{ n: 4, smokerTemp: 190 }],
        [
          { n: 5, smokerTemp: 200 },
          { n: 6, food1Temp: 100 },
        ],
        [{ n: 7, smokerTemp: 210 }],
      ],
      expected: { smokerReady: { state: 'ready', readyAt: at(7), temperature: 210 } },
    },
    {
      name: 'does not count a redelivered Reading twice for Smoker Ready (#368)',
      cook: { targetTemps: { grill: 225 } },
      batches: [[{ n: 1, smokerTemp: 226 }], [{ n: 1, smokerTemp: 226 }]],
      expected: { smokerReady: { state: 'pending' } },
      writes: 1,
    },
    {
      name: 'never makes the Smoker ready for a cook with no Smoker Target, but keeps the newest Reading seen',
      cook: { targetTemps: { probe1: 203 } },
      batches: [
        [
          { n: 1, smokerTemp: 225 },
          { n: 2, smokerTemp: 225 },
        ],
      ],
      expected: { smokerReady: { state: 'pending' }, smokerReadyStored: { seen: at(2) } },
    },
    {
      name: 'reaches the Smoker and a Milestone on the same Readings: one write for both rules',
      cook: { targetTemps: { grill: 240, probe1: 50 } },
      batches: [
        [{ n: 1, smokerTemp: 240, food1Temp: 60 }],
        [{ n: 2, smokerTemp: 241, food1Temp: 61 }],
      ],
      expected: {
        targetsReached: { probe1: { reachedAt: at(2) } },
        smokerReady: { state: 'ready', readyAt: at(2), temperature: 241 },
      },
      writes: 2,
    },
    {
      name: 'never reaches a channel with no reading and leaves its state unchanged',
      cook: { targetTemps: { probe1: 203, probe2: 160 } },
      batches: [
        [
          { n: 1, food1Temp: 204 },
          { n: 2, food1Temp: 205 },
        ],
        [{ n: 3, food2Temp: 161 }],
        [{ n: 4, food1Temp: 205 }],
        [{ n: 5, food2Temp: 162 }],
      ],
      expected: {
        targetsReached: { probe1: { reachedAt: at(2) }, probe2: { reachedAt: at(5) } },
      },
    },
    {
      name: 'never reaches a channel that has no target',
      cook: { targetTemps: { probe1: 203 } },
      batches: [
        [
          { n: 1, smokerTemp: 900, food2Temp: 900 },
          { n: 2, smokerTemp: 900, food2Temp: 900 },
        ],
      ],
      expected: { targetsReached: undefined },
    },
    {
      name: 'applies the readings of an event in timestamp order',
      cook: { targetTemps: { probe1: 203 } },
      batches: [
        [
          { n: 3, food1Temp: 204 },
          { n: 1, food1Temp: 150 },
          { n: 2, food1Temp: 203 },
        ],
      ],
      expected: { targetsReached: { probe1: { reachedAt: at(3) } } },
    },
    {
      name: 'does not count a reading delivered twice as two readings',
      cook: { targetTemps: { probe1: 203 } },
      batches: [
        [{ n: 1, food1Temp: 204 }],
        [{ n: 1, food1Temp: 204 }],
        [{ n: 2, food1Temp: 204 }],
        [
          { n: 1, food1Temp: 204 },
          { n: 2, food1Temp: 204 },
        ],
      ],
      expected: { targetsReached: { probe1: { reachedAt: at(2) } } },
      writes: 2,
    },
    {
      name: 'does not re-arm a probe on a reading older than its reach',
      cook: { targetTemps: { probe1: 203 } },
      batches: [
        [
          { n: 2, food1Temp: 204 },
          { n: 3, food1Temp: 205 },
        ],
        [{ n: 1, food1Temp: 150 }],
      ],
      expected: { targetsReached: { probe1: { reachedAt: at(3) } } },
      writes: 1,
    },
    {
      name: 'raises Smoker out of Range 2 minutes after Smoker Ready, judged on the Smoker after the Readings (#296)',
      cook: { targetTemps: { grill: 225 } },
      batches: [
        [
          { n: 1, smokerTemp: 230 },
          { n: 2, smokerTemp: 231 },
        ],
        OUT_OF_RANGE,
        [{ n: 27, smokerTemp: 301 }],
      ],
      expected: {
        alarms: [
          {
            id: `smokerOutOfRange:${at(27)}`,
            kind: 'smokerOutOfRange',
            raisedAt: at(27),
            temperature: 301,
          },
        ],
      },
    },
    {
      name: 'raises no Smoker Alarm for a cook out of range for 2 minutes before Smoker Ready',
      cook: { targetTemps: { grill: 225 } },
      batches: [OUT_OF_RANGE, [{ n: 27, smokerTemp: 301 }]],
      expected: { alarms: undefined, smokerReady: { state: 'pending' } },
    },
    {
      name: 'raises Food Probe Lost for a Food Port with a Cut that sends nothing for 30 s (#298)',
      cook: { cuts: [BUTT] },
      batches: [0, 1, 2, 3, 4, 5, 6].map(n => [{ n, smokerTemp: 225 }]),
      expected: {
        alarms: [
          {
            id: `foodProbeLost:1:${at(6)}`,
            kind: 'foodProbeLost',
            raisedAt: at(6),
            foodPort: 1,
            cutId: 'cut-butt',
          },
        ],
      },
    },
    {
      name: 'clears Food Probe Lost when the Food Port sends again (#298)',
      cook: { cuts: [BUTT] },
      batches: [
        ...[0, 1, 2, 3, 4, 5, 6].map(n => [{ n, smokerTemp: 225 }]),
        [
          { n: 7, smokerTemp: 225, food1Temp: 150 },
          { n: 8, smokerTemp: 225, food1Temp: 151 },
        ],
      ],
      expected: {
        alarms: [expect.objectContaining({ kind: 'foodProbeLost', clearedAt: at(8) })],
      },
    },
    {
      name: 'writes when only the Smoker changes: the Alarms had already looked at the Reading',
      cook: {
        targetTemps: { grill: 225 },
        cuts: [],
        alarmsStored: { seen: at(5), foodSeen: at(5) },
      },
      batches: [[{ n: 1, smokerTemp: 226 }]],
      expected: {
        smokerReady: { state: 'pending' },
        alarmsStored: { seen: at(5), foodSeen: at(5), deviceHeardAt: ARRIVED.toISOString() },
      },
      writes: 1,
    },
    {
      name: 'writes when only the Alarms change: Food Probe Lost on Readings without the Smoker Probe',
      cook: { cuts: [BUTT] },
      batches: [0, 1, 2, 3, 4, 5, 6].map(n => [{ n, food2Temp: 100 }]),
      expected: {
        smokerReadyStored: undefined,
        alarms: [expect.objectContaining({ kind: 'foodProbeLost', raisedAt: at(6) })],
      },
    },
    {
      name: 'writes only when the Device was heard (#297) for Readings that change no rule',
      cook: { targetTemps: { probe1: 203 }, milestonesSeen: { probe1: at(5) }, cuts: [] },
      batches: [[{ n: 1, food1Temp: 150 }], [{ n: 2, food1Temp: 150 }]],
      // The second batch arrives at the same time: nothing new to record.
      expected: { alarms: undefined, alarmsStored: { deviceHeardAt: ARRIVED.toISOString() } },
      writes: 1,
    },
    {
      name: 'writes nothing for a Cook on another Device',
      cook: { targetTemps: { probe1: 203 } },
      batches: [
        [
          { n: 1, food1Temp: 204, deviceId: 'smoker-b' },
          { n: 2, food1Temp: 205 },
        ],
      ],
      expected: { targetsReached: undefined },
      writes: 0,
    },
    {
      name: 'writes nothing for Readings taken before the start or after the stop (#586)',
      cook: { targetTemps: { probe1: 203 }, startTime: at(10), endTime: at(20) },
      batches: [
        [
          { n: 9, food1Temp: 204 },
          { n: 20, food1Temp: 205 },
          { n: 21, food1Temp: 206 },
        ],
      ],
      expected: { milestonesPending: undefined },
      writes: 0,
    },
    {
      name: "drops #237's smoker reach on its write, carrying its alerts (legacy cleanup)",
      cook: {
        targetTemps: { grill: 225, probe1: 203 },
        targetsReached: { grill: { reachedAt: at(1) }, probe1: { reachedAt: at(1) } },
        targetsPending: { probe2: at(1) },
        targetsSeen: { probe1: at(1) },
        targetsAlerted: { grill: at(1), probe1: at(1) },
      },
      batches: [[{ n: 2, smokerTemp: 100 }]],
      expected: {
        targetsReached: { probe1: { reachedAt: at(1) } },
        targetsPending: undefined,
        targetsSeen: undefined,
        targetsAlerted: undefined,
        smokerReadyAlerted: at(1),
        milestonesAlerted: { probe1: at(1) },
        smokerReady: { state: 'ready', readyAt: at(1), temperature: 225 },
      },
      writes: 1,
    },
    {
      name: 'keeps the stored Milestone alerts of a cook with Cuts on its write',
      cook: {
        targetTemps: { probe1: 203 },
        cuts: [
          {
            ...BUTT,
            milestones: [
              {
                id: 'probe1',
                temperature: 203,
                action: 'Wrap',
                state: 'reached',
                reachedAt: at(1),
              },
            ],
          },
        ],
        milestonesAlerted: { probe1: at(1) },
        targetsAlerted: { probe1: at(0) },
      },
      batches: [[{ n: 2, smokerTemp: 100 }]],
      expected: { milestonesAlerted: { probe1: at(1) }, targetsAlerted: undefined },
      writes: 1,
    },
    {
      name: "carries a pre-Cuts cook's probe watermark (#355): a redelivered Reading does not count again",
      cook: {
        targetTemps: { probe1: 160 },
        targetsSeen: { probe1: at(2) },
      },
      batches: [
        [
          { n: 1, food1Temp: 166 },
          { n: 2, food1Temp: 167 },
        ],
        [
          { n: 3, food1Temp: 168 },
          { n: 4, food1Temp: 169 },
        ],
      ],
      expected: { targetsReached: { probe1: { reachedAt: at(4) } }, targetsSeen: undefined },
      // The first batch writes only that the Device was heard (#297).
      writes: 2,
    },
    {
      name: "carries a pre-Cuts cook's pending probe (#355), but not one already reached",
      cook: {
        targetTemps: { probe1: 203, probe2: 165 },
        targetsReached: { probe1: { reachedAt: at(1) } },
        targetsPending: { probe1: at(1), probe2: at(1) },
      },
      batches: [[{ n: 2, food2Temp: 170 }]],
      expected: {
        targetsReached: { probe1: { reachedAt: at(1) }, probe2: { reachedAt: at(2) } },
        milestonesPending: undefined,
      },
    },
    {
      name: 'never makes the Smoker ready while its Smoker Target is cleared, though the history has one',
      cook: { smokerTargets: [{ temperature: 225, setAt: at(0) }] },
      batches: [
        [
          { n: 1, smokerTemp: 226 },
          { n: 2, smokerTemp: 227 },
        ],
      ],
      expected: { smokerReady: { state: 'pending' }, smokerReadyStored: { seen: at(2) } },
    },
  ])('$name', ({ cook, batches, expected, writes }) => {
    const after = afterBatches(stored(cook), batches);
    for (const [field, value] of Object.entries(expected)) {
      expect([field, after.cook[field]]).toEqual([field, value]);
    }
    if (writes !== undefined) expect(after.writes).toBe(writes);
  });
});

/** A step of {@link afterEvents}: an event, or the fields to check at that point. */
type Step = ActiveCookEvent | { readonly check: Record<string, unknown> };

/** One batch of Readings from the Cook's Device. */
function readings(...batch: Batch): ActiveCookEvent {
  return {
    kind: 'readingsArrived',
    deviceId: DEVICE,
    readings: readingsOf(batch),
    arrivedAt: ARRIVED,
  };
}

const FOOD_PORT_IDS: readonly Cut['foodPort'][] = [1, 2, 3, 4];

/** PUT /cooks/{cookId}/targets for per-probe targets: `grill` as the Smoker
 *  Target, each `probeN` a Cut on Food Port N with one Milestone `probeN`. */
function edited(targets: Record<string, number>, n: number): ActiveCookEvent {
  const { grill, ...probes } = targets;
  // The Cuts the #355 bridge makes of the probe targets, so a pre-Cuts Cook's
  // save keeps its Milestone ids.
  const cuts = Object.entries(probes).map(([probe, temperature]) => {
    const foodPort = FOOD_PORT_IDS.find(port => probe === `probe${port}`);
    if (foodPort === undefined) throw new Error(`${probe} is not a Food Port's target`);
    return {
      id: `food-port-${foodPort}`,
      name: `Food ${foodPort}`,
      meatType: 'brisket',
      foodPort,
      milestones: [{ id: probe, temperature, action: 'Target reached' }],
    };
  });
  return {
    kind: 'cutsEdited',
    cuts,
    smokerTarget: grill,
    at: at(n),
  };
}

function expectFields(cook: Record<string, unknown>, expected: Record<string, unknown>): void {
  for (const [field, value] of Object.entries(expected)) {
    expect([field, cook[field]]).toEqual([field, value]);
  }
}

/** As {@link afterBatches}, for any events, checking each `check` on the way. */
function afterEvents(
  cook: StoredCookDocument,
  steps: readonly Step[]
): { cook: Record<string, unknown>; writes: number } {
  let current = cook;
  let writes = 0;
  for (const step of steps) {
    if ('check' in step) {
      expectFields(current as unknown as Record<string, unknown>, step.check);
      continue;
    }
    const fields = changeOn(step)(current);
    if (fields === undefined) continue;
    writes += 1;
    current = JSON.parse(JSON.stringify({ ...current, ...fields })) as StoredCookDocument;
  }
  return { cook: current as unknown as Record<string, unknown>, writes };
}

const READY = { state: 'ready' as const, readyAt: at(2), temperature: 226 };
const AT_225 = { targetTemps: { grill: 225 }, smokerTargets: [{ temperature: 225, setAt: at(0) }] };
const OPEN = {
  id: `smokerOutOfRange:${at(10)}`,
  kind: 'smokerOutOfRange' as const,
  raisedAt: at(10),
  temperature: 300,
};
const WRAP: Cut = {
  ...BUTT,
  milestones: [
    {
      id: 'wrap',
      temperature: 165,
      action: 'Wrap',
      smokerTarget: 250,
      state: 'reached',
      reachedAt: at(5),
    },
    { id: 'pull', temperature: 203, action: 'Pull', state: 'pending' },
  ],
};
const WRAP_NO_TARGET: Cut = {
  ...WRAP,
  milestones: WRAP.milestones.map(({ smokerTarget: _dropped, ...m }) => m),
};
const ackMilestone = (milestoneId: string, n: number): ActiveCookEvent => ({
  kind: 'milestoneAcknowledged',
  milestoneId,
  at: at(n),
});
const ackAlarm = (alarmId: string, n: number): ActiveCookEvent => ({
  kind: 'alarmAcknowledged',
  alarmId,
  at: at(n),
});
const smokerTarget = (temperature: number, n: number): ActiveCookEvent => ({
  kind: 'smokerTargetSet',
  smokerTarget: temperature,
  at: at(n),
});
const smokerRange = (range: number): ActiveCookEvent => ({
  kind: 'smokerRangeSet',
  smokerRange: range,
});

describe("Active Cook: the Owner's commands (#668)", () => {
  it.each<{
    name: string;
    cook: Partial<StoredCookDocument>;
    steps: Step[];
    expected: Record<string, unknown>;
    writes?: number;
  }>([
    {
      name: 'Alarm acknowledged: the open Alarm gets its time, so it is not due again',
      cook: { alarms: [OPEN], alarmsStored: { notifiedAt: { [OPEN.id]: at(10) } } },
      steps: [ackAlarm(OPEN.id, 12)],
      expected: {
        alarms: [{ ...OPEN, acknowledgedAt: at(12) }],
        alarmsStored: { notifiedAt: { [OPEN.id]: at(10) } },
      },
      writes: 1,
    },
    {
      // #668: the acknowledgement now carries the module's legacy cleanup too.
      name: "Alarm acknowledged: drops #237's targetsAlerted, carrying its smoker alert",
      cook: {
        targetTemps: { grill: 225 },
        alarms: [OPEN],
        targetsAlerted: { grill: at(2) },
      },
      steps: [ackAlarm(OPEN.id, 12)],
      expected: {
        alarms: [{ ...OPEN, acknowledgedAt: at(12) }],
        targetsAlerted: undefined,
        smokerReadyAlerted: at(2),
      },
      writes: 1,
    },
    {
      name: 'Alarm acknowledged: no write for an Alarm already acknowledged',
      cook: { alarms: [{ ...OPEN, acknowledgedAt: at(11) }] },
      steps: [ackAlarm(OPEN.id, 12)],
      expected: { alarms: [{ ...OPEN, acknowledgedAt: at(11) }] },
      writes: 0,
    },
    {
      name: 'Alarm acknowledged: no write for an Alarm already cleared',
      cook: { alarms: [{ ...OPEN, clearedAt: at(11) }] },
      steps: [ackAlarm(OPEN.id, 12)],
      expected: { alarms: [{ ...OPEN, clearedAt: at(11) }] },
      writes: 0,
    },
    {
      name: 'Alarm acknowledged: no write for an Alarm the Cook does not have',
      cook: { alarms: [OPEN] },
      steps: [ackAlarm('smokerOutOfRange:nope', 12)],
      expected: { alarms: [OPEN] },
      writes: 0,
    },
    {
      name: 'Milestone acknowledged: applies its Smoker Target to the history, Smoker Ready pending, the open Alarm cleared',
      cook: { ...AT_225, smokerRange: 15, smokerReady: READY, cuts: [WRAP], alarms: [OPEN] },
      steps: [ackMilestone('wrap', 20)],
      expected: {
        targetTemps: { grill: 250 },
        smokerTargets: [
          { temperature: 225, setAt: at(0) },
          { temperature: 250, setAt: at(20) },
        ],
        smokerReady: { state: 'pending' },
        smokerRange: 15,
        cuts: [
          {
            ...WRAP,
            milestones: [
              { ...WRAP.milestones[0], state: 'acknowledged', acknowledgedAt: at(20) },
              WRAP.milestones[1],
            ],
          },
        ],
        alarms: [{ ...OPEN, clearedAt: at(20) }],
      },
      writes: 1,
    },
    {
      name: 'Milestone acknowledged: starts the history of a Cook stored before #368 from its Smoker Target at start',
      cook: { targetTemps: { grill: 225 }, cuts: [WRAP] },
      steps: [ackMilestone('wrap', 20)],
      expected: {
        smokerTargets: [
          { temperature: 225, setAt: at(0) },
          { temperature: 250, setAt: at(20) },
        ],
        smokerRange: 25,
      },
    },
    {
      name: 'Milestone acknowledged: one with no Smoker Target leaves the Smoker Target, history, Smoker Ready and Alarm alone',
      cook: { ...AT_225, smokerReady: READY, cuts: [WRAP_NO_TARGET], alarms: [OPEN] },
      steps: [ackMilestone('wrap', 20)],
      expected: {
        targetTemps: { grill: 225 },
        smokerTargets: AT_225.smokerTargets,
        smokerReady: READY,
        alarms: [OPEN],
        cuts: [
          expect.objectContaining({
            milestones: [
              expect.objectContaining({ id: 'wrap', state: 'acknowledged' }),
              WRAP.milestones[1],
            ],
          }),
        ],
      },
      writes: 1,
    },
    {
      name: 'Milestone acknowledged: no write for a pending Milestone, nor for one acknowledged again',
      cook: { ...AT_225, cuts: [WRAP] },
      steps: [ackMilestone('pull', 20), ackMilestone('wrap', 21), ackMilestone('wrap', 22)],
      expected: {
        cuts: [
          expect.objectContaining({
            milestones: [expect.objectContaining({ acknowledgedAt: at(21) }), WRAP.milestones[1]],
          }),
        ],
      },
      writes: 1,
    },
    {
      name: 'Milestone acknowledged: no write for a Milestone the Cook does not have',
      cook: { ...AT_225, cuts: [WRAP] },
      steps: [ackMilestone('nope', 20)],
      expected: {},
      writes: 0,
    },
    {
      name: 'Smoker Target set: joins the history, Smoker Ready pending, the open Alarm cleared, the newest Reading seen kept',
      cook: {
        ...AT_225,
        smokerRange: 25,
        smokerReady: READY,
        smokerReadyStored: { seen: at(2) },
        alarms: [OPEN],
      },
      steps: [smokerTarget(275, 20)],
      expected: {
        targetTemps: { grill: 275 },
        smokerTargets: [
          { temperature: 225, setAt: at(0) },
          { temperature: 275, setAt: at(20) },
        ],
        smokerRange: 25,
        smokerReady: { state: 'pending' },
        smokerReadyStored: { seen: at(2) },
        alarms: [{ ...OPEN, clearedAt: at(20) }],
      },
      writes: 1,
    },
    {
      name: 'Smoker Target set: no write for the Smoker Target already current, which keeps its Alarm open',
      cook: { ...AT_225, smokerReady: READY, alarms: [OPEN] },
      steps: [smokerTarget(225, 20)],
      expected: { smokerReady: READY, alarms: [OPEN] },
      writes: 0,
    },
    {
      name: 'Smoker Target set: a cleared Smoker Target set again, even the last value, joins the history',
      cook: { ...AT_225, targetTemps: undefined, smokerReady: READY },
      steps: [smokerTarget(225, 20)],
      expected: {
        targetTemps: { grill: 225 },
        smokerTargets: [
          { temperature: 225, setAt: at(0) },
          { temperature: 225, setAt: at(20) },
        ],
        smokerReady: { state: 'pending' },
        alarms: undefined,
        alarmsStored: undefined,
      },
    },
    {
      name: 'Smoker Target set: the last value of the history, out of step with targetTemps, sets targetTemps alone',
      cook: { targetTemps: { grill: 225 }, smokerTargets: [{ temperature: 250, setAt: at(0) }] },
      steps: [smokerTarget(250, 20)],
      expected: {
        targetTemps: { grill: 250 },
        smokerTargets: [{ temperature: 250, setAt: at(0) }],
      },
      writes: 1,
    },
    {
      name: 'Smoker Target set: the targetTemps value, out of step with the history, joins the history',
      cook: { targetTemps: { grill: 225 }, smokerTargets: [{ temperature: 250, setAt: at(0) }] },
      steps: [smokerTarget(225, 20)],
      expected: {
        smokerTargets: [
          { temperature: 250, setAt: at(0) },
          { temperature: 225, setAt: at(20) },
        ],
      },
      writes: 1,
    },
    {
      name: "Smoker Target set: keeps a pre-Cuts Cook's probe targets",
      cook: { targetTemps: { grill: 225, probe1: 203 } },
      steps: [smokerTarget(250, 20)],
      expected: { targetTemps: { grill: 250, probe1: 203 } },
    },
    {
      name: 'Smoker Range set: the range from now on; Smoker Ready, the history and the open Alarm are kept',
      cook: {
        ...AT_225,
        smokerRange: 25,
        smokerReady: READY,
        smokerReadyStored: { pending: at(3) },
        alarms: [OPEN],
      },
      steps: [smokerRange(10)],
      expected: {
        smokerRange: 10,
        smokerReady: READY,
        smokerReadyStored: { pending: at(3) },
        smokerTargets: AT_225.smokerTargets,
        targetTemps: { grill: 225 },
        alarms: [OPEN],
      },
      writes: 1,
    },
    {
      name: 'Smoker Range set: no write for the range already set',
      cook: { ...AT_225, smokerRange: 25 },
      steps: [smokerRange(25)],
      expected: { smokerRange: 25 },
      writes: 0,
    },
    {
      name: 'Smoker Range set: a Cook stored before #368 gets its history and range with the change',
      cook: { targetTemps: { grill: 225 } },
      steps: [smokerRange(30)],
      expected: {
        smokerTargets: [{ temperature: 225, setAt: at(0) }],
        smokerRange: 30,
        smokerReady: { state: 'pending' },
      },
    },
    {
      name: 'Cuts edited: re-arms a Milestone whose temperature changes, and drops what #237 had pending',
      cook: {
        targetTemps: { grill: 225, probe1: 203 },
        targetsReached: { probe1: { reachedAt: at(2) } },
        targetsPending: { grill: at(3) },
      },
      steps: [edited({ grill: 250, probe1: 165 }, 20)],
      expected: {
        targetsReached: undefined,
        targetsPending: undefined,
        targetTemps: { grill: 250 },
      },
    },
    {
      name: 'Cuts edited: no write for a save of the values the Cook has',
      cook: {
        targetTemps: { grill: 225, probe1: 203 },
        targetsReached: { probe1: { reachedAt: at(2) } },
        targetsPending: { grill: at(3) },
      },
      steps: [edited({ grill: 225, probe1: 203 }, 20)],
      expected: { targetsReached: { probe1: { reachedAt: at(2) } } },
      writes: 0,
    },
    {
      name: "Cuts edited: drops #237's smoker reach with the first change (Smoker Ready replaced it)",
      cook: {
        targetTemps: { grill: 225, probe1: 203 },
        targetsReached: { grill: { reachedAt: at(2) }, probe1: { reachedAt: at(2) } },
      },
      steps: [edited({ grill: 225, probe1: 165 }, 20)],
      expected: { targetsReached: undefined },
    },
    {
      name: "Cuts edited: drops #237's targetsAlerted, carrying its smoker alert",
      cook: {
        targetTemps: { grill: 225 },
        targetsAlerted: { grill: at(2) },
      },
      steps: [edited({ grill: 250 }, 20)],
      expected: { targetsAlerted: undefined, smokerReadyAlerted: at(2) },
    },
    {
      name: 'Cuts edited: clears the reached state of a removed Milestone',
      cook: {
        targetTemps: { grill: 225, probe1: 203 },
        targetsReached: { probe1: { reachedAt: at(2) } },
      },
      steps: [edited({ grill: 225 }, 20)],
      expected: { targetsReached: undefined, cuts: [] },
    },
    {
      name: 'Cuts edited: each new Smoker Target joins the history with when it was set; the current one again adds nothing',
      cook: { targetTemps: { grill: 225, probe1: 203 } },
      steps: [
        edited({ grill: 250, probe1: 203 }, 10),
        edited({ grill: 275, probe1: 203 }, 20),
        edited({ grill: 275, probe1: 203 }, 30),
      ],
      expected: {
        smokerTargets: [
          { temperature: 225, setAt: at(0) },
          { temperature: 250, setAt: at(10) },
          { temperature: 275, setAt: at(20) },
        ],
        targetTemps: { grill: 275 },
        smokerReady: { state: 'pending' },
      },
      writes: 2,
    },
    {
      name: 'Cuts edited: clearing the Smoker Target keeps the history and Smoker Ready, clears the open Alarm, and stops the rule',
      cook: { ...AT_225, smokerReady: READY, alarms: [OPEN] },
      steps: [
        edited({}, 20),
        { check: { smokerReady: READY, alarms: [{ ...OPEN, clearedAt: at(20) }] } },
        readings({ n: 21, smokerTemp: 225 }, { n: 22, smokerTemp: 225 }),
      ],
      expected: {
        targetTemps: undefined,
        smokerTargets: AT_225.smokerTargets,
        smokerReady: READY,
        smokerReadyStored: { seen: at(22) },
      },
      writes: 2,
    },
    {
      name: 'Cuts edited: a stored Smoker Target that is not a number is none, so clearing it keeps the open Alarm',
      cook: {
        ...AT_225,
        // A null the TypeScript types rule out, as Cosmos can still hold it.
        targetTemps: JSON.parse('{"grill": null}'),
        smokerReady: READY,
        alarms: [OPEN],
      },
      steps: [edited({}, 20)],
      expected: { alarms: [OPEN] },
      writes: 1,
    },
    {
      name: 'Cuts edited: never counts a late Reading from while the Smoker Target was cleared',
      cook: { targetTemps: { grill: 225 } },
      steps: [
        edited({}, 0),
        readings({ n: 3, smokerTemp: 100 }),
        edited({ grill: 225 }, 4),
        readings({ n: 1, smokerTemp: 225 }, { n: 2, smokerTemp: 225 }),
      ],
      expected: { smokerReady: { state: 'pending' } },
    },
    {
      name: 'Cuts edited, then Readings: a changed Milestone is reached again at the second Reading after the change',
      cook: { targetTemps: { probe1: 165 } },
      steps: [
        readings({ n: 1, food1Temp: 170 }, { n: 2, food1Temp: 171 }),
        { check: { targetsReached: { probe1: { reachedAt: at(2) } } } },
        edited({ probe1: 203 }, 2),
        readings({ n: 3, food1Temp: 190 }),
        { check: { targetsReached: undefined } },
        readings({ n: 4, food1Temp: 203 }, { n: 5, food1Temp: 204 }),
      ],
      expected: { targetsReached: { probe1: { reachedAt: at(5) } } },
    },
    {
      name: 'Cuts edited, then Readings: a new temperature already met is reached on the next two Readings, not on one',
      cook: { targetTemps: { probe1: 203 } },
      steps: [
        readings({ n: 1, food1Temp: 181 }),
        edited({ probe1: 175 }, 1),
        readings({ n: 2, food1Temp: 181 }),
        { check: { targetsReached: undefined } },
        readings({ n: 3, food1Temp: 181 }),
      ],
      expected: { targetsReached: { probe1: { reachedAt: at(3) } } },
    },
    {
      name: 'Cuts edited, then Readings: a Reading pending under the old temperature does not count towards the new one',
      cook: { targetTemps: { probe1: 180 } },
      steps: [
        readings({ n: 1, food1Temp: 185 }),
        { check: { milestonesPending: { probe1: at(1) } } },
        edited({ probe1: 182 }, 1),
        readings({ n: 2, food1Temp: 185 }),
        { check: { targetsReached: undefined } },
        readings({ n: 3, food1Temp: 185 }),
      ],
      expected: { targetsReached: { probe1: { reachedAt: at(3) } } },
    },
    {
      name: 'Cuts edited, then Readings: a redelivered Reading counted under the old temperature does not count again',
      cook: { targetTemps: { probe1: 165 } },
      steps: [
        readings({ n: 1, food1Temp: 170 }, { n: 2, food1Temp: 171 }),
        edited({ probe1: 168 }, 2),
        { check: { milestonesSeen: { probe1: at(2) } } },
        readings({ n: 1, food1Temp: 170 }, { n: 2, food1Temp: 171 }),
        { check: { targetsReached: undefined, milestonesPending: undefined } },
        readings({ n: 3, food1Temp: 172 }),
        { check: { targetsReached: undefined } },
        readings({ n: 4, food1Temp: 172 }),
      ],
      expected: { targetsReached: { probe1: { reachedAt: at(4) } }, milestonesSeen: undefined },
    },
    {
      name: 'Cuts edited, then Readings: the watermark is kept while a new Reading is pending, even when the next falls short',
      cook: { targetTemps: { probe1: 165 } },
      steps: [
        readings({ n: 1, food1Temp: 170 }, { n: 2, food1Temp: 171 }),
        edited({ probe1: 168 }, 2),
        readings({ n: 3, food1Temp: 170 }),
        readings({ n: 4, food1Temp: 160 }),
        { check: { milestonesPending: undefined } },
        readings({ n: 1, food1Temp: 170 }, { n: 2, food1Temp: 171 }),
      ],
      expected: {
        targetsReached: undefined,
        milestonesPending: undefined,
        milestonesSeen: { probe1: at(2) },
      },
    },
    {
      name: 'Cuts edited, then Readings: the watermark is kept across a second edit before any new Reading',
      cook: { targetTemps: { probe1: 165 }, targetsReached: { probe1: { reachedAt: at(2) } } },
      steps: [
        edited({ probe1: 168 }, 3),
        edited({ probe1: 166 }, 4),
        readings({ n: 1, food1Temp: 170 }, { n: 2, food1Temp: 171 }),
      ],
      expected: { milestonesSeen: { probe1: at(2) }, targetsReached: undefined },
    },
  ])('$name', ({ cook, steps, expected, writes }) => {
    const after = afterEvents(stored(cook), steps);
    expectFields(after.cook, expected);
    if (writes !== undefined) expect(after.writes).toBe(writes);
  });

  it.each<{ name: string; cook: Partial<StoredCookDocument>; alarm: boolean; milestone: boolean }>([
    { name: 'a Cook with neither', cook: {}, alarm: false, milestone: false },
    {
      name: 'a Cook with both, acknowledged or not',
      cook: { alarms: [{ ...OPEN, acknowledgedAt: at(11) }], cuts: [WRAP] },
      alarm: true,
      milestone: true,
    },
    {
      name: 'a pending Milestone in the second Cut',
      cook: {
        cuts: [
          { ...BUTT, id: 'cut-1' },
          { ...WRAP, id: 'cut-2' },
        ],
      },
      alarm: false,
      milestone: true,
    },
  ])('holds the Alarm and the Milestone the commands name: $name', ({ cook, alarm, milestone }) => {
    const knows = (event: ActiveCookEvent) => !namesUnknownTarget(stored(cook), event);
    expect([
      knows({ kind: 'alarmAcknowledged', alarmId: OPEN.id, at: at(9) }),
      knows({ kind: 'milestoneAcknowledged', milestoneId: 'pull', at: at(9) }),
      knows({ kind: 'smokerRangeSet', smokerRange: 10 }),
    ]).toEqual([alarm, milestone, true]);
  });
});

describe('Active Cook: what was sent, and Stop (#667)', () => {
  const notified = (n: number, ...alarmIds: string[]): ActiveCookEvent => ({
    kind: 'notificationsSent',
    sent: alarmIds.map(alarmId => ({ kind: 'smokerOutOfRange', alarmId })),
    at: new Date(at(n)),
  });
  const sent = (...notifications: DueNotification[]): ActiveCookEvent => ({
    kind: 'notificationsSent',
    sent: notifications,
    at: new Date(at(20)),
  });
  const MILESTONE_SENT: DueNotification = {
    kind: 'milestone',
    milestoneId: 'wrap',
    cutName: 'Pork butt',
    action: 'Wrap',
    reachedAt: at(5),
    temperature: 165,
  };
  const SMOKER_SENT: DueNotification = { kind: 'smokerReady', reachedAt: at(2), temperature: 225 };
  const activityFields = { activityUpdatedAt: at(20), activityState: { smoker: 230 } };

  it.each<{
    name: string;
    cook: Partial<StoredCookDocument>;
    steps: Step[];
    expected: Record<string, unknown>;
    writes: number;
  }>([
    {
      name: "Notifications sent, an Alarm: the open Alarm's Notification time is recorded",
      cook: { alarms: [OPEN] },
      steps: [notified(12, OPEN.id)],
      expected: { alarms: [OPEN], alarmsStored: { notifiedAt: { [OPEN.id]: at(12) } } },
      writes: 1,
    },
    {
      name: 'Notifications sent, an Alarm: no write for an Alarm cleared since it was sent',
      cook: { alarms: [{ ...OPEN, clearedAt: at(11) }] },
      steps: [notified(12, OPEN.id)],
      expected: { alarmsStored: undefined },
      writes: 0,
    },
    {
      name: 'Notifications sent, an Alarm: the Notification time of an Alarm no longer open is forgotten',
      cook: {
        alarms: [{ ...OPEN, id: 'foodProbeLost:old', clearedAt: at(11) }, OPEN],
        alarmsStored: { notifiedAt: { 'foodProbeLost:old': at(9) } },
      },
      steps: [notified(12, OPEN.id)],
      expected: { alarmsStored: { notifiedAt: { [OPEN.id]: at(12) } } },
      writes: 1,
    },
    {
      name: "Notifications sent, an Alarm: writes only what it records, keeping #237's targetsAlerted",
      cook: { alarms: [OPEN], targetsAlerted: { grill: at(2) } },
      steps: [notified(12, OPEN.id)],
      expected: { targetsAlerted: { grill: at(2) }, smokerReadyAlerted: undefined },
      writes: 1,
    },
    {
      name: 'Notifications sent: Smoker Ready and the Milestone are recorded at the time they were reached',
      cook: { ...AT_225, smokerReady: READY, cuts: [WRAP] },
      steps: [sent(SMOKER_SENT, MILESTONE_SENT)],
      expected: { smokerReadyAlerted: at(2), milestonesAlerted: { wrap: at(5) } },
      writes: 1,
    },
    {
      name: 'Notifications sent: no write for an alert of a time the Cook no longer holds',
      cook: {
        ...AT_225,
        smokerReady: { state: 'pending' },
        cuts: [WRAP],
        milestonesAlerted: { wrap: at(5) },
      },
      steps: [sent(SMOKER_SENT, { ...MILESTONE_SENT, reachedAt: at(1) })],
      expected: { smokerReadyAlerted: undefined, milestonesAlerted: { wrap: at(5) } },
      writes: 0,
    },
    {
      name: 'Notifications sent: no write when every alert is already recorded',
      cook: { ...AT_225, smokerReady: READY, smokerReadyAlerted: at(2), cuts: [WRAP] },
      steps: [sent(SMOKER_SENT)],
      expected: { smokerReadyAlerted: at(2) },
      writes: 0,
    },
    {
      name: 'Notifications sent: no write for Smoker Ready sent for another time, or a Milestone sent at its time',
      cook: { ...AT_225, smokerReady: READY },
      steps: [
        sent(
          { ...SMOKER_SENT, reachedAt: at(1) },
          { ...MILESTONE_SENT, milestoneId: 'other', reachedAt: at(2) }
        ),
      ],
      expected: { smokerReadyAlerted: undefined },
      writes: 0,
    },
    {
      name: 'Notifications sent: no write for a Milestone sent for another reach, another Milestone, or Smoker Ready at its time',
      cook: { ...AT_225, smokerReady: { state: 'pending' }, cuts: [WRAP] },
      steps: [
        sent(
          { ...MILESTONE_SENT, reachedAt: at(1) },
          { ...MILESTONE_SENT, milestoneId: 'other' },
          { ...SMOKER_SENT, reachedAt: at(5) }
        ),
      ],
      expected: { milestonesAlerted: undefined },
      writes: 0,
    },
    {
      name: 'Notifications sent: an Alarm and a Milestone sent together are both recorded',
      cook: { ...AT_225, cuts: [WRAP], alarms: [OPEN] },
      steps: [
        {
          kind: 'notificationsSent',
          sent: [MILESTONE_SENT, { kind: 'smokerOutOfRange', alarmId: OPEN.id }],
          at: new Date(at(12)),
        },
      ],
      expected: {
        milestonesAlerted: { wrap: at(5) },
        alarmsStored: { notifiedAt: { [OPEN.id]: at(12) } },
      },
      writes: 1,
    },
    {
      name: 'Activity updated: recorded onto the channel the update used, with no #237 cleanup',
      cook: {
        liveActivityChannelId: 'ch-1',
        targetsAlerted: { grill: at(2) },
      },
      steps: [{ kind: 'activityUpdated', channelId: 'ch-1', fields: activityFields }],
      expected: {
        liveActivityChannelId: 'ch-1',
        ...activityFields,
        targetsAlerted: { grill: at(2) },
      },
      writes: 1,
    },
    {
      name: 'Activity updated: no write once another channel is stored',
      cook: { liveActivityChannelId: 'ch-2' },
      steps: [{ kind: 'activityUpdated', channelId: 'ch-1', fields: activityFields }],
      expected: { liveActivityChannelId: 'ch-2', activityUpdatedAt: undefined },
      writes: 0,
    },
    {
      name: 'Activity restarted: recorded onto the channel it replaced, with no channel before, and no #237 cleanup',
      cook: { targetsAlerted: { grill: at(2) } },
      steps: [
        {
          kind: 'activityRestarted',
          channelId: undefined,
          fields: { liveActivityChannelId: 'ch-new', activityStartedAt: at(20) },
        },
      ],
      expected: {
        liveActivityChannelId: 'ch-new',
        activityStartedAt: at(20),
        targetsAlerted: { grill: at(2) },
      },
      writes: 1,
    },
    {
      name: 'Activity restarted: no write once another channel is stored, and no #237 cleanup',
      cook: {
        liveActivityChannelId: 'ch-2',
        targetsAlerted: { grill: at(2) },
      },
      steps: [
        {
          kind: 'activityRestarted',
          channelId: 'ch-1',
          fields: { liveActivityChannelId: 'ch-new', activityStartedAt: at(20) },
        },
      ],
      expected: { liveActivityChannelId: 'ch-2', targetsAlerted: { grill: at(2) } },
      writes: 0,
    },
  ])('$name', ({ cook, steps, expected, writes }) => {
    const after = afterEvents(stored(cook), steps);
    expectFields(after.cook, expected);
    expect(after.writes).toBe(writes);
  });

  it.each<{
    name: string;
    cook: Partial<StoredCookDocument>;
    expected: Partial<StoredCookDocument> | undefined;
  }>([
    {
      name: 'clears the open Alarm at the stop, keeping the one already cleared',
      cook: {
        alarms: [OPEN, { ...OPEN, id: 'foodProbeLost:old', clearedAt: at(5) }],
        alarmsStored: { notifiedAt: { [OPEN.id]: at(12) } },
      },
      expected: {
        alarms: [
          { ...OPEN, clearedAt: at(30) },
          { ...OPEN, id: 'foodProbeLost:old', clearedAt: at(5) },
        ],
        alarmsStored: { notifiedAt: { [OPEN.id]: at(12) } },
      },
    },
    { name: 'writes nothing for a Cook that never had an Alarm', cook: {}, expected: undefined },
  ])('Stopped: $name', ({ cook, expected }) => {
    expect(storedCookRules.stopped(stored(cook), at(30))).toEqual(expected);
  });

  it("returns a pre-Cuts cook's probe targets as its Cuts, and a Cook's own Cuts as they are", () => {
    const legacy = stored({
      targetTemps: { grill: 225, probe1: 203 },
    });
    // #355's bridge: one Cut per probe target, "Food N" on Food Port N, its
    // one Milestone `probeN`; a blank meat type is "meat".
    const bridged = (foodPort: 1 | 4, temperature: number, meatType: string) => ({
      id: `food-port-${foodPort}`,
      name: `Food ${foodPort}`,
      meatType,
      foodPort,
      milestones: [
        { id: `probe${foodPort}`, temperature, action: 'Target reached', state: 'pending' },
      ],
    });
    expect(cutsOf(legacy)).toEqual([bridged(1, 203, 'brisket')]);
    expect(cutsOf(stored({ meatType: ' ', targetTemps: { probe1: 203, probe4: 160 } }))).toEqual([
      bridged(1, 203, 'meat'),
      bridged(4, 160, 'meat'),
    ]);
    expect(storedCookRules.returnedFields(legacy).cuts).toEqual(cutsOf(legacy));
    // #237's smoker reach without a Smoker Target is no Smoker Ready.
    const reachWithoutTarget = stored({
      targetsReached: { grill: { reachedAt: at(1) } },
    });
    expect(storedCookRules.returnedFields(reachWithoutTarget).smokerReady).toEqual({
      state: 'pending',
    });
    expect(cutsOf(stored({ cuts: [WRAP] }))).toEqual([WRAP]);
    expect(storedCookRules.returnedFields(stored({ cuts: [WRAP] })).cuts).toBeUndefined();
    expect(storedCookRules.returnedFields(stored()).cuts).toBeUndefined();
  });
});

describe('Active Cook: startedFields', () => {
  it.each<{ name: string; smokerTarget?: number; targetTemps?: Record<string, number> }>([
    {
      name: 'stores the Smoker Target as targetTemps.grill',
      smokerTarget: 225,
      targetTemps: { grill: 225 },
    },
    { name: 'stores no targetTemps for a Cook started without one' },
  ])('$name', ({ smokerTarget, targetTemps }) => {
    const fields = startedFields({ smokerTarget, at: at(0) });
    expect(Object.prototype.hasOwnProperty.call(fields, 'targetTemps')).toBe(
      targetTemps !== undefined
    );
    expect(fields.targetTemps).toEqual(targetTemps);
  });
});

describe("Active Cook: the lock screen's Cuts (#355, #380)", () => {
  const BRISKET: Cut = {
    id: 'cut-1',
    name: 'Brisket point',
    meatType: 'beef',
    foodPort: 1,
    milestones: [
      { id: 'wrap', temperature: 165, action: 'Wrap', state: 'pending' },
      { id: 'pull', temperature: 203, action: 'Pull', state: 'pending' },
    ],
  };
  const withStates = (...states: Array<Partial<Cut['milestones'][number]>>): Cut => ({
    ...BRISKET,
    milestones: BRISKET.milestones.map((m, i) => ({ ...m, ...states[i] })),
  });
  const reached = (n: number) => ({ state: 'reached' as const, reachedAt: at(n) });
  const NAMES = { probe1: 'Brisket point' };

  it.each<{
    name: string;
    cook: Partial<StoredCookDocument>;
    targets: Record<string, number>;
    reached: Record<string, { reachedAt: string }>;
    names: Record<string, string>;
  }>([
    {
      name: "each Food Port's next pending Milestone, and no reach before one",
      cook: { cuts: [BRISKET] },
      targets: { probe1: 165 },
      reached: {},
      names: NAMES,
    },
    {
      name: 'a reached, unacknowledged Milestone as reached, and the next one as the target',
      cook: { cuts: [withStates(reached(2))] },
      targets: { probe1: 203 },
      reached: { probe1: { reachedAt: at(2) } },
      names: NAMES,
    },
    {
      name: "a Cut's newest reached Milestone as its target once none is pending, so the reach still shows",
      cook: { cuts: [withStates(reached(2), reached(3))] },
      targets: { probe1: 203 },
      reached: { probe1: { reachedAt: at(3) } },
      names: NAMES,
    },
    {
      name: 'the newest reach of a Cut, whatever its Milestone order',
      cook: { cuts: [withStates(reached(3), reached(2))] },
      targets: { probe1: 165 },
      reached: { probe1: { reachedAt: at(3) } },
      names: NAMES,
    },
    {
      name: 'the first of two Milestones reached at the same instant, however its time is written',
      cook: {
        cuts: [withStates(reached(3), { ...reached(3), reachedAt: at(3).replace('.000Z', 'Z') })],
      },
      targets: { probe1: 165 },
      reached: { probe1: { reachedAt: at(3) } },
      names: NAMES,
    },
    {
      name: 'a reached Milestone, not a newer acknowledged one, once none is pending',
      cook: {
        cuts: [
          withStates({ ...reached(4), state: 'acknowledged', acknowledgedAt: at(5) }, reached(2)),
        ],
      },
      targets: { probe1: 203 },
      reached: { probe1: { reachedAt: at(2) } },
      names: NAMES,
    },
    {
      name: 'an acknowledged Milestone dropped from the reached',
      cook: { cuts: [withStates({ ...reached(2), state: 'acknowledged', acknowledgedAt: at(3) })] },
      targets: { probe1: 203 },
      reached: {},
      names: NAMES,
    },
    {
      name: "a pre-Cuts cook's reached probe target kept, under its bridged Cut's name",
      cook: {
        targetTemps: { grill: 225, probe1: 203 },
        targetsReached: { probe1: { reachedAt: at(2) } },
      },
      targets: { probe1: 203 },
      reached: { probe1: { reachedAt: at(2) } },
      names: { probe1: 'Food 1' },
    },
    {
      name: "each Food Port's Cut named, and nothing for a Port without one",
      cook: {
        cuts: [
          BRISKET,
          { id: 'cut-3', name: 'Pork butt', meatType: 'pork', foodPort: 3, milestones: [] },
        ],
      },
      targets: { probe1: 165 },
      reached: {},
      names: { probe1: 'Brisket point', probe3: 'Pork butt' },
    },
  ])('$name', ({ cook, targets, reached: probesReached, names }) => {
    expect(activityCutsOf(stored(cook))).toStrictEqual({ targets, reached: probesReached, names });
  });
});

describe('Active Cook: readingsOfCook (#586)', () => {
  const reading = (n: number, cookId?: string) => ({ deviceId: DEVICE, timestamp: at(n), cookId });

  it.each([
    {
      name: 'keeps the Readings taken inside [startTime, endTime), whatever their tag',
      cook: { startTime: at(2), endTime: at(5) },
      readings: [reading(1, 'cook-1'), reading(2, 'cook-0'), reading(4), reading(5, 'cook-1')],
      kept: [at(2), at(4)],
    },
    {
      name: 'keeps every Reading from the start on while the Cook is Active',
      cook: { startTime: at(2) },
      readings: [reading(1), reading(2), reading(10_000)],
      kept: [at(2), at(10_000)],
    },
  ])('$name', ({ cook, readings, kept }) => {
    expect(readingsOfCook(cook, readings).map(r => r.timestamp)).toEqual(kept);
  });
});

describe('Active Cook: the timer questions', () => {
  const ready = { state: 'ready' as const, readyAt: at(2), temperature: 226 };
  const wrap = {
    ...BUTT,
    milestones: [
      {
        id: 'm-wrap',
        temperature: 165,
        action: 'Wrap',
        state: 'reached' as const,
        reachedAt: at(3),
      },
      { id: 'm-pull', temperature: 203, action: 'Pull', state: 'pending' as const },
    ],
  };

  it.each<{ name: string; cook: Partial<StoredCookDocument>; due: string[] }>([
    { name: 'no alert for a Cook with nothing reached', cook: {}, due: [] },
    {
      name: 'Smoker Ready first, then the reached Milestones in Cut order',
      cook: { smokerReady: ready, cuts: [wrap] },
      due: [`smokerReady@${at(2)}`, `milestone:m-wrap@${at(3)}`],
    },
    {
      name: 'none once each is recorded as alerted at its time',
      cook: {
        smokerReady: ready,
        smokerReadyAlerted: at(2),
        cuts: [wrap],
        milestonesAlerted: { 'm-wrap': at(3) },
      },
      due: [],
    },
    {
      name: 'a Milestone reached again after its alert is due again',
      cook: { cuts: [wrap], milestonesAlerted: { 'm-wrap': at(1) } },
      due: [`milestone:m-wrap@${at(3)}`],
    },
    {
      name: 'no alert for a Milestone acknowledged before its alert was sent',
      cook: {
        cuts: [
          {
            ...wrap,
            milestones: [{ ...wrap.milestones[0], state: 'acknowledged' as const }],
          },
        ],
      },
      due: [],
    },
    {
      name: "a pre-Cuts cook's reach, through the bridge, not alerted twice for #237's record",
      cook: {
        targetTemps: { probe1: 203, grill: 225 },
        targetsReached: { probe1: { reachedAt: at(4) }, grill: { reachedAt: at(1) } },
        targetsAlerted: { grill: at(1) },
      },
      due: [`milestone:probe1@${at(4)}`],
    },
    {
      name: "a pre-Cuts cook's reach recorded since #355 in milestonesAlerted, not alerted again",
      cook: {
        targetTemps: { probe1: 203 },
        targetsReached: { probe1: { reachedAt: at(4) } },
        milestonesAlerted: { probe1: at(4) },
      },
      due: [],
    },
    {
      name: "a cook with Cuts ignores #237's targetsAlerted",
      cook: {
        cuts: [{ ...wrap, milestones: [{ ...wrap.milestones[0], id: 'probe1' }] }],
        targetsAlerted: { probe1: at(3) },
      },
      due: [`milestone:probe1@${at(3)}`],
    },
  ])('Smoker Ready and Milestones due: $name', ({ cook, due }) => {
    expect(
      smokerReadyAndMilestonesDue(stored(cook)).map(d =>
        d.kind === 'smokerReady'
          ? `smokerReady@${d.reachedAt}`
          : `milestone:${d.milestoneId}@${d.reachedAt}`
      )
    ).toEqual(due);
  });

  const raised = Date.parse(at(10));
  const alarm = {
    id: 'smokerOutOfRange:x',
    kind: 'smokerOutOfRange' as const,
    raisedAt: at(10),
    temperature: 300,
  };
  const notified = { notifiedAt: { [alarm.id]: at(10) } };
  const OUT: DueNotification = { kind: 'smokerOutOfRange', alarmId: alarm.id, temperature: 300 };
  const lost = (port: 1 | 2, cutId: string) => ({
    id: `foodProbeLost:${port}`,
    kind: 'foodProbeLost' as const,
    raisedAt: at(10),
    foodPort: port,
    cutId,
  });

  it.each<{
    name: string;
    cook: Partial<StoredCookDocument>;
    nowMs: number;
    due: DueNotification[];
  }>([
    {
      name: 'an Alarm never notified is due at once',
      cook: { alarms: [alarm] },
      nowMs: raised,
      due: [OUT],
    },
    {
      name: 'not again before 2 minutes',
      cook: { alarms: [alarm], alarmsStored: notified },
      nowMs: raised + ALARM_REPEAT_MS - 1,
      due: [],
    },
    {
      name: 'again at 2 minutes',
      cook: { alarms: [alarm], alarmsStored: notified },
      nowMs: raised + ALARM_REPEAT_MS,
      due: [OUT],
    },
    {
      name: 'never once acknowledged',
      cook: { alarms: [{ ...alarm, acknowledgedAt: at(11) }] },
      nowMs: raised,
      due: [],
    },
    {
      name: 'never once the Alarm cleared',
      cook: { alarms: [{ ...alarm, clearedAt: at(11) }], alarmsStored: notified },
      nowMs: raised + ALARM_REPEAT_MS,
      due: [],
    },
    {
      name: 'never once the Cook stopped',
      cook: { alarms: [alarm], status: 'completed' },
      nowMs: raised,
      due: [],
    },
    {
      name: 'a Smoker out of Range carries the current Smoker Target',
      cook: { ...AT_225, alarms: [alarm] },
      nowMs: raised,
      due: [{ ...OUT, smokerTarget: 225 }],
    },
    {
      name: 'a stored Smoker Target that is not a number is none: no Smoker Target to word',
      // A null the TypeScript types rule out, as Cosmos can still hold it.
      cook: { targetTemps: JSON.parse('{"grill": null}'), alarms: [alarm] },
      nowMs: raised,
      due: [OUT],
    },
    {
      name: 'a Food Probe Lost carries its Food Port, and its Cut while the Cut is on the Cook',
      cook: { cuts: [BUTT], alarms: [lost(1, BUTT.id), lost(2, 'cut-gone')] },
      nowMs: raised,
      due: [
        { kind: 'foodProbeLost', alarmId: 'foodProbeLost:1', foodPort: 1, cutName: 'Pork butt' },
        { kind: 'foodProbeLost', alarmId: 'foodProbeLost:2', foodPort: 2 },
      ],
    },
  ])('Alarms due: $name', ({ cook, nowMs, due }) => {
    expect(alarmsDue(stored(cook), new Date(nowMs))).toEqual(due);
  });

  const HOUR = 60 * 60 * 1000;
  const AFTER = ACTIVITY_RESTART_AFTER_MS;
  const hours = (h: number) => new Date(START_MS + h * HOUR);

  it.each<{ name: string; cook: Partial<StoredCookDocument>; now: Date; due: boolean }>([
    {
      name: 'not due just before the activity is 7½ hours old',
      cook: {},
      now: hours(7.49),
      due: false,
    },
    { name: 'due when the activity is 7½ hours old', cook: {}, now: hours(7.5), due: true },
    {
      name: 'counted from the last restart once there has been one',
      cook: { activityStartedAt: hours(7.5).toISOString() },
      now: hours(14.9),
      due: false,
    },
    {
      name: 'due 7½ hours after the last restart',
      cook: { activityStartedAt: hours(7.5).toISOString() },
      now: hours(15),
      due: true,
    },
    { name: 'never for a stopped Cook', cook: { status: 'completed' }, now: hours(9), due: false },
    {
      name: 'at once when the Cook holds a channel no activity subscribed to',
      cook: { activityResubscribe: true },
      now: hours(0.1),
      due: true,
    },
    {
      name: 'not for a resubscribe mark on a stopped Cook',
      cook: { activityResubscribe: true, status: 'completed' },
      now: hours(0.1),
      due: false,
    },
    {
      name: 'never for a Cook whose start cannot be read',
      cook: { startTime: 'not a time' },
      now: hours(100),
      due: false,
    },
  ])('Live Activity restart: $name', ({ cook, now, due }) => {
    expect(activityRestartDue(stored(cook), now, AFTER)).toBe(due);
  });
});

describe('Active Cook: Device Silent (#297)', () => {
  /** Live for 15 s after a Reading arrives (a 5 s reading interval). */
  const LIVE_MS = 15_000;
  const second = (s: number): Date => new Date(START_MS + s * 1000);

  function check(
    cook: StoredCookDocument,
    s: number,
    latestReadingAt?: string
  ): Partial<StoredCookDocument> | undefined {
    return changeOn({
      kind: 'deviceSilenceChecked',
      at: second(s),
      liveWindowMs: LIVE_MS,
      latestReadingAt,
    })(cook);
  }

  function arrived(
    cook: StoredCookDocument,
    s: number,
    n: number
  ): Partial<StoredCookDocument> | undefined {
    return changeOn({
      kind: 'readingsArrived',
      deviceId: DEVICE,
      readings: readingsOf([{ n, smokerTemp: 225 }]),
      arrivedAt: second(s),
    })(cook);
  }

  it('writes nothing at 1:59 after the Device stopped being Live', () => {
    const cook = stored({ alarmsStored: { deviceHeardAt: second(0).toISOString() } });
    expect(check(cook, 15 + 119)).toBeUndefined();
  });

  it('raises the Alarm at 2:00 on the server clock, kept with the other Alarms', () => {
    const smoker = {
      id: `smokerOutOfRange:${at(3)}`,
      kind: 'smokerOutOfRange' as const,
      raisedAt: at(3),
      temperature: 300,
    };
    const cook = stored({
      alarms: [smoker],
      alarmsStored: { seen: at(3), deviceHeardAt: second(0).toISOString() },
    });
    const raisedAt = second(135).toISOString();
    expect(check(cook, 135)).toEqual({
      alarms: [smoker, { id: `deviceSilent:${raisedAt}`, kind: 'deviceSilent', raisedAt }],
      alarmsStored: { seen: at(3), deviceHeardAt: second(0).toISOString() },
    });
  });

  it('counts from the start when no Reading has arrived during the Cook', () => {
    expect(check(stored(), 119)).toBeUndefined();
    expect(check(stored(), 120)?.alarms).toEqual([
      expect.objectContaining({ kind: 'deviceSilent', raisedAt: second(120).toISOString() }),
    ]);
  });

  it("counts from the Device's newest Reading on a cook running when #297 deployed", () => {
    // Started an hour ago, nothing arrived since the deploy; the newest
    // Reading was taken at 3600 s.
    const running = stored({ startTime: new Date(START_MS - 3_600_000).toISOString() });
    const newest = second(3600).toISOString();
    expect(check(running, 3600 + 15 + 119, newest)).toBeUndefined();
    const raisedAt = second(3600 + 15 + 120).toISOString();
    expect(check(running, 3600 + 15 + 120, newest)).toEqual({
      alarms: [{ id: `deviceSilent:${raisedAt}`, kind: 'deviceSilent', raisedAt }],
      alarmsStored: { deviceHeardAt: newest },
    });
    // A stored arrival wins over the newest Reading's own time.
    const heard = stored({ alarmsStored: { deviceHeardAt: second(0).toISOString() } });
    expect(check(heard, 135, second(100).toISOString())?.alarms).toHaveLength(1);
  });

  it('raises it once: an open Alarm writes nothing on the next check', () => {
    const cook = stored(check(stored(), 120));
    expect(check(cook, 600)).toBeUndefined();
  });

  it('clears it when a Reading arrives, a buffered one stamped before the Alarm included', () => {
    const raised = stored(check(stored(), 120));
    // Reading 2 was taken at 10 s and arrives at 200 s, sent on reconnect.
    const fields = arrived(raised, 200, 2);
    expect(fields?.alarms).toEqual([
      expect.objectContaining({ kind: 'deviceSilent', clearedAt: second(200).toISOString() }),
    ]);
    expect(fields?.alarmsStored?.deviceHeardAt).toBe(second(200).toISOString());
    // The count starts over from that arrival.
    const cleared = stored({ ...raised, ...fields });
    expect(check(cleared, 200 + 15 + 119)).toBeUndefined();
    expect(check(cleared, 200 + 15 + 120)?.alarms).toHaveLength(2);
  });

  it('is not heard on Readings that belong to no Cook of this Device', () => {
    // The Cook started at 50 s (Reading 10), so the Alarm is raised at 170 s.
    const late = stored({ startTime: at(10) });
    const raised = stored({ ...late, ...check(late, 170) });
    expect(raised.alarms).toHaveLength(1);
    // Reading 1 was taken before the Cook started.
    expect(arrived(raised, 200, 1)).toBeUndefined();
  });

  it("keeps the Device's arrival when another Alarm write rewrites the rule's record", () => {
    const raised = stored(check(stored({ alarmsStored: { deviceHeardAt: at(0) } }), 15 + 120));
    const id = `deviceSilent:${second(135).toISOString()}`;
    const notified = changeOn({
      kind: 'notificationsSent',
      sent: [{ kind: 'deviceSilent', alarmId: id }],
      at: second(140),
    })(raised);
    expect(notified?.alarmsStored).toEqual({
      deviceHeardAt: at(0),
      notifiedAt: { [id]: second(140).toISOString() },
    });
  });

  it('is acknowledged, notified and cleared on stop as any Alarm', () => {
    const raised = stored(check(stored(), 120));
    const id = `deviceSilent:${second(120).toISOString()}`;
    expect(alarmsDue(raised, second(121))).toEqual([{ kind: 'deviceSilent', alarmId: id }]);
    const acknowledged = changeOn({ kind: 'alarmAcknowledged', alarmId: id, at: at(30) })(raised);
    expect(acknowledged?.alarms).toEqual([expect.objectContaining({ id, acknowledgedAt: at(30) })]);
    expect(storedCookRules.stopped(raised, at(40))?.alarms).toEqual([
      expect.objectContaining({ id, clearedAt: at(40) }),
    ]);
  });
});

describe('Active Cook: what the Owner sees (#760)', () => {
  it.each<{ name: string; after: Partial<StoredCookDocument>; sees: boolean }>([
    { name: 'nothing changed', after: {}, sees: false },
    { name: 'the Smoker Range', after: { smokerRange: 10 }, sees: true },
    { name: 'the Smoker Target', after: { targetTemps: { grill: 230 } }, sees: true },
    { name: 'an Alarm', after: { alarms: [OPEN] }, sees: true },
    { name: 'the Lock-screen channel', after: { liveActivityChannelId: 'channel-2' }, sees: false },
    { name: 'Lock-screen bookkeeping', after: { activityUpdatedAt: at(3) }, sees: false },
    { name: 'what was notified', after: { smokerReadyAlerted: at(3) }, sees: false },
    { name: 'the rules’ counters', after: { milestonesSeen: { probe1: at(3) } }, sees: false },
  ])('$name: $sees', ({ after, sees }) => {
    const before = stored({ targetTemps: { grill: 225 }, liveActivityChannelId: 'channel-1' });
    expect(ownerSeesChange(before, { ...before, ...after })).toBe(sees);
  });

  // #784: a list first written empty (a Cook started with no Cuts) is no change.
  // Not `smokerTargets`: `toCook` always returns it, so it is never absent.
  it.each(['cuts', 'alarms', 'photos'] as const)(
    'an absent %s becoming [] is no change; becoming non-empty is',
    field => {
      const before = stored();
      delete before[field];
      expect(ownerSeesChange(before, { ...before, [field]: [] })).toBe(false);
      expect(ownerSeesChange({ ...before, [field]: [] }, before)).toBe(false);
      const item = {
        cuts: BUTT,
        alarms: OPEN,
        photos: 'photo-1',
      }[field];
      expect(ownerSeesChange(before, { ...before, [field]: [item] })).toBe(true);
      expect(ownerSeesChange({ ...before, [field]: [] }, { ...before, [field]: [item] })).toBe(
        true
      );
    }
  );
});
