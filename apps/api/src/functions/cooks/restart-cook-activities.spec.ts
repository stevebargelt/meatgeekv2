/**
 * #830 — the restart timer with one faked `lockScreen` port. The whole restart
 * against a fake Apple is in ./lock-screen/cook-activity-restart.spec.ts; here
 * the timer's own part: which Cooks it asks the module to restart, that it
 * records the event the module hands back through the Active Cook module, and
 * that a failure costs one Cook its tick, never the sweep.
 */
import { InvocationContext, type Timer } from '@azure/functions';

import { CooksRepository } from '../../shared/cosmos/cooks-repository';
import { FakeCooksContainer } from '../../shared/cosmos/fake-cooks-container.testing';
import { storedCookRules, type ActiveCookEvent } from './active-cook/active-cook';
import {
  ACTIVITY_RESTART_AFTER_MS,
  defaultLockScreenActivity,
  type LockScreenActivity,
  type LockScreenLogger,
} from './lock-screen/lock-screen-activity';
import { lockScreenPort } from './lock-screen-port.testing';
import {
  defaultRestartCookActivitiesDeps,
  restartCookActivitiesHandler,
  restartDueCookActivities,
  type RestartCookActivitiesDeps,
} from './restart-cook-activities';

const OWNER = 'owner-a';
const START = new Date('2026-12-07T06:00:00.000Z');
const DUE = new Date(START.getTime() + ACTIVITY_RESTART_AFTER_MS);

function cook(id: string, activityStartedAt = START.toISOString()) {
  return {
    id,
    userId: OWNER,
    deviceId: `smoker-${id}`,
    name: 'Brisket',
    status: 'active' as const,
    startTime: START.toISOString(),
    liveActivityChannelId: `channel-${id}`,
    activityStartedAt,
  };
}

const TIMER: Timer = {
  isPastDue: false,
  schedule: { adjustForDST: true },
  scheduleStatus: {
    last: DUE.toISOString(),
    next: DUE.toISOString(),
    lastUpdated: DUE.toISOString(),
  },
};

/** An invocation whose log lines are kept as `<level> <message>`. */
function invocation() {
  const lines: string[] = [];
  const context = new InvocationContext({
    invocationId: 'inv-1',
    logHandler: (level, ...args) => void lines.push(`${level} ${args.map(String).join(' ')}`),
  });
  return { lines, context };
}

const restarted = (from: string, to: string): ActiveCookEvent => ({
  kind: 'activityRestarted',
  channelId: from,
  fields: { liveActivityChannelId: to, activityStartedAt: DUE.toISOString() },
});

type Restart = LockScreenActivity['restart'];

/** A port whose `restart` does what the test says with the `record` it is given. */
function world(restart: Restart, cooks: Array<ReturnType<typeof cook>> = [cook('cook-1')]) {
  const container = new FakeCooksContainer();
  for (const c of cooks) container.seed(c);
  const repository = new CooksRepository(container.asContainer(), storedCookRules);
  // The fake container answers point reads only: the listing names every seeded
  // Cook, and the timer's own re-read decides which are due.
  jest
    .spyOn(repository, 'listActivityRestartsDue')
    .mockImplementation(async () =>
      cooks.map(({ id, userId, deviceId }) => ({ id, userId, deviceId }))
    );
  const asked: string[] = [];
  const loggers: LockScreenLogger[] = [];
  const deps: RestartCookActivitiesDeps = {
    getRepository: () => repository,
    lockScreen: logger => {
      loggers.push(logger);
      return lockScreenPort({
        restart: async (c, record) => {
          asked.push(c.id);
          return restart(c, record);
        },
      });
    },
    restartAfterMs: () => ACTIVITY_RESTART_AFTER_MS,
    now: () => DUE,
  };
  return { container, deps, asked, loggers, peek: (id: string) => container.peek(OWNER, id) };
}

/** The module's answer once it has offered `event` to `record`, as the real one does. */
const recording =
  (event: ActiveCookEvent): Restart =>
  async (_cook, record) => {
    const landed = (await record?.(event)) ?? true;
    return {
      outcome: { started: 1, accepted: 1, endedOld: landed, recorded: landed },
      event,
    };
  };

describe('restartDueCookActivities with one lockScreen port (#830)', () => {
  it('records the returned event as returned, and counts the restart', async () => {
    const w = world(recording(restarted('channel-cook-1', 'channel-new')));

    const sweep = await restartDueCookActivities(w.deps);

    expect(w.asked).toEqual(['cook-1']);
    expect(w.peek('cook-1')).toMatchObject({
      liveActivityChannelId: 'channel-new',
      activityStartedAt: DUE.toISOString(),
    });
    expect(sweep).toEqual({ due: 1, restarted: 1, started: 1, accepted: 1 });
  });

  it('records nothing when no event comes back', async () => {
    const w = world(async () => ({
      outcome: { started: 0, accepted: 0, endedOld: false, recorded: false },
    }));

    const sweep = await restartDueCookActivities(w.deps);

    expect(w.asked).toEqual(['cook-1']);
    expect(w.peek('cook-1')).toMatchObject({
      liveActivityChannelId: 'channel-cook-1',
      activityStartedAt: START.toISOString(),
    });
    expect(sweep).toEqual({ due: 1, restarted: 0, started: 0, accepted: 0 });
  });

  it('the event lands only on the channel the restart replaced: `record` answers false', async () => {
    const answers: boolean[] = [];
    const w = world(async (c, record) => {
      if (record === undefined) throw new Error('the timer records through `record`');
      answers.push(await record(restarted('channel-someone-else', 'channel-new')));
      return { outcome: { started: 1, accepted: 1, endedOld: false, recorded: false } };
    });

    const sweep = await restartDueCookActivities(w.deps);

    expect(answers).toEqual([false]);
    expect(w.peek('cook-1')).toMatchObject({ liveActivityChannelId: 'channel-cook-1' });
    expect(sweep.restarted).toBe(0);
  });

  it('asks only about Cooks still due when read again', async () => {
    const w = world(recording(restarted('channel-cook-1', 'channel-new')), [
      cook('cook-1'),
      cook('cook-2', DUE.toISOString()),
    ]);

    await restartDueCookActivities(w.deps);

    expect(w.asked).toEqual(['cook-1']);
  });

  it('a lockScreen failure costs that Cook its tick, never the sweep or the handler', async () => {
    const w = world(
      async c => {
        if (c.id === 'cook-1') throw new Error('boom');
        return recording(restarted('channel-cook-2', 'channel-new'))(c, undefined);
      },
      [cook('cook-1'), cook('cook-2')]
    );

    const sweep = await restartDueCookActivities(w.deps);

    expect(w.asked).toEqual(['cook-1', 'cook-2']);
    expect(sweep).toEqual({ due: 2, restarted: 1, started: 1, accepted: 1 });
    const { lines, context } = invocation();
    await expect(
      restartCookActivitiesHandler(
        TIMER,
        context,
        world(async () => {
          throw new Error('boom');
        }).deps
      )
    ).resolves.toBeUndefined();
    expect(lines.filter(line => line.startsWith('warning'))).toEqual([]);
  });

  it('a lockScreen that cannot be built costs that Cook its tick, never the listing warning', async () => {
    const w = world(recording(restarted('channel-cook-2', 'channel-new')), [
      cook('cook-1'),
      cook('cook-2'),
    ]);
    const build = w.deps.lockScreen;
    let builds = 0;
    w.deps.lockScreen = logger => {
      builds += 1;
      if (builds === 1) throw new Error('boom');
      return build(logger);
    };
    const { lines, context } = invocation();

    await restartCookActivitiesHandler(TIMER, context, w.deps);

    expect(w.asked).toEqual(['cook-2']);
    expect(lines).toEqual([
      'information activity-restart: due=2 restarted=1 activityStarts=1 accepted=1',
    ]);
  });

  it("gives the module the invocation's logger", async () => {
    const w = world(recording(restarted('channel-cook-1', 'channel-new')));
    const { lines, context } = invocation();

    await restartCookActivitiesHandler(TIMER, context, w.deps);
    w.loggers[0].warn('from the module');
    w.loggers[0].log('from the module');

    expect(lines).toEqual(
      expect.arrayContaining(['warning from the module', 'information from the module'])
    );
  });

  it('logs one count line for a tick with due Cooks, and none for a tick without', async () => {
    const due = invocation();
    await restartCookActivitiesHandler(
      TIMER,
      due.context,
      world(recording(restarted('channel-cook-1', 'channel-new'))).deps
    );
    const idle = invocation();
    await restartCookActivitiesHandler(
      TIMER,
      idle.context,
      world(recording(restarted('channel-cook-1', 'channel-new')), []).deps
    );

    expect(due.lines).toEqual([
      'information activity-restart: due=1 restarted=1 activityStarts=1 accepted=1',
    ]);
    expect(idle.lines).toEqual([]);
  });

  it('a listing that fails is one warning, and asks the module nothing', async () => {
    const w = world(recording(restarted('channel-cook-1', 'channel-new')));
    const { getRepository } = w.deps;
    const repository = getRepository();
    jest
      .spyOn(repository, 'listActivityRestartsDue')
      .mockRejectedValue(new Error('https://acct.documents.azure.com 503'));
    const { lines, context } = invocation();

    await restartCookActivitiesHandler(TIMER, context, w.deps);

    expect(lines).toEqual([
      'warning activity-restart: the due cooks could not be listed; retried next minute',
    ]);
    expect(w.asked).toEqual([]);
  });

  it('defaults to `defaultLockScreenActivity`', () => {
    expect(defaultRestartCookActivitiesDeps.lockScreen).toBe(defaultLockScreenActivity);
  });
});
