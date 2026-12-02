import type { Cut, TemperatureReading } from '@meatgeekv2/api-interfaces';

import type { StoredCookDocument } from '../../../shared/cosmos/cooks-repository';
import { ALARM_REPEAT_MS } from '../alarm-rule';
import { ACTIVITY_RESTART_AFTER_MS } from '../cook-activity-restart';
import {
  activityRestartDue,
  alarmsDueToRepeat,
  alertsDue,
  changeOn,
  readingsOfCook,
} from './active-cook';

/**
 * The Active Cook module at its interface (#666): a stored Cook and an event
 * in, the fields `updateActiveCook` writes (or no write) out; a stored Cook in,
 * the timer functions' answers out. The rules behind it keep their own specs
 * (../smoker-rule.spec.ts, ../milestone-rule.spec.ts, ../alarm-rule.spec.ts);
 * the handlers' specs keep the wiring.
 */

const DEVICE = 'smoker-a';
const START_MS = Date.UTC(2026, 10, 25, 18, 0, 0);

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
        alarmsStored: { seen: at(5), foodSeen: at(5) },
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
      name: 'writes nothing for Readings that change no rule',
      cook: { targetTemps: { probe1: 203 }, milestonesSeen: { probe1: at(5) }, cuts: [] },
      batches: [[{ n: 1, food1Temp: 150 }]],
      expected: {},
      writes: 0,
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
      } as Partial<StoredCookDocument>,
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
      } as Partial<StoredCookDocument>,
      batches: [[{ n: 2, smokerTemp: 100 }]],
      expected: { milestonesAlerted: { probe1: at(1) }, targetsAlerted: undefined },
      writes: 1,
    },
  ])('$name', ({ cook, batches, expected, writes }) => {
    const after = afterBatches(stored(cook), batches);
    for (const [field, value] of Object.entries(expected)) {
      expect([field, after.cook[field]]).toEqual([field, value]);
    }
    if (writes !== undefined) expect(after.writes).toBe(writes);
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
      name: "a pre-Cuts cook's reach, through the bridge, not alerted twice for #237's record",
      cook: {
        targetTemps: { probe1: 203, grill: 225 },
        targetsReached: { probe1: { reachedAt: at(4) }, grill: { reachedAt: at(1) } },
        targetsAlerted: { grill: at(1) },
      } as Partial<StoredCookDocument>,
      due: [`milestone:probe1@${at(4)}`],
    },
  ])('alerts due: $name', ({ cook, due }) => {
    expect(
      alertsDue(stored(cook)).map(d =>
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

  it.each<{ name: string; cook: Partial<StoredCookDocument>; nowMs: number; due: string[] }>([
    {
      name: 'an Alarm never notified is due at once',
      cook: { alarms: [alarm] },
      nowMs: raised,
      due: [alarm.id],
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
      due: [alarm.id],
    },
    {
      name: 'never once acknowledged',
      cook: { alarms: [{ ...alarm, acknowledgedAt: at(11) }] },
      nowMs: raised,
      due: [],
    },
    {
      name: 'never once the Cook stopped',
      cook: { alarms: [alarm], status: 'completed' },
      nowMs: raised,
      due: [],
    },
  ])('Alarms due to repeat: $name', ({ cook, nowMs, due }) => {
    expect(alarmsDueToRepeat(stored(cook), new Date(nowMs)).map(a => a.id)).toEqual(due);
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
