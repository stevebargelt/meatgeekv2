/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import { within } from '../lib/signalr';
import milestoneGroup, {
  CUT_FOOD_PORT,
  FOOD_BACK_ARGS,
  FOOD_PROBE_LOST_MS,
  FOOD_PROBE_POLL,
  MILESTONE_POLL,
  MILESTONE_SMOKER_TARGET,
  MILESTONE_TEMPERATURE,
  NO_FOOD_ARGS,
} from './milestone-reached.proof';
import { MADE_UP_PHONE_TOKEN_ID, TOKEN_GONE_POLL } from '../lib/notification-steps';
import {
  FakeMode,
  Run,
  StubOptions,
  TOKEN,
  TWIN_SECOND_TIMESTAMP,
  TWIN_TIMESTAMP,
  fakeClock,
  currentStub,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  run,
  runAgainstStub,
  simReading,
  stub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('milestone reached (against the stub and a fake simdevice)', () => {
  const GROUP = 'milestone reached ›';
  const STEPS = [
    'POST /devices/claim claims the simulated device for the owner',
    'any cook already active on the simulated device is stopped',
    'POST /users/me/push-tokens registers a made-up phone token, and GET lists it by its id',
    'POST /cooks with a Cut whose Milestone is below the simulated Food 1 starts a cook with it pending: 201',
    'simdevice --twin --count 2 applies the cook and sends two readings tagged with it',
    "GET /cooks/{cookId} shows the Cut's Milestone reached at the second reading",
    'GET /users/me/push-tokens no longer lists the made-up token: Apple answered the Notification BadDeviceToken',
    'POST /cooks/{cookId}/milestones/{milestoneId}/acknowledge acknowledges it and applies its Smoker Target: 200',
    "simdevice --twin --count 2 --interval 30s --no-food 1 sends two readings without the Cut's Food Port, 30 s apart",
    'GET /cooks/{cookId} shows a Food Probe Lost Alarm for Food Port 1 and the Cut, raised 30 s after the first reading without it',
    'simdevice --twin --count 2 --interval 30s sends Food 1 again, and GET /cooks/{cookId} shows the Alarm cleared at the second reading',
    'POST /cooks/{cookId}/stop stops the cook: 200, and it keeps its acknowledged Milestone, Smoker Target and cleared Alarm',
    'no cook is left active on the simulated device, and no made-up token is registered',
  ];
  const CLEANUP = STEPS[STEPS.length - 1];
  const runMilestone = (options: StubOptions = {}, mode: FakeMode = 'ok') =>
    runAgainstStub(options, mode, [milestoneGroup]);
  const expectFailedAt = (result: Run, step: number, message: string) => {
    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(`FAIL ${GROUP} ${STEPS[step]}`);
    expect(result.failures[0]).toContain(message);
    STEPS.slice(step + 1, -1).forEach(skipped =>
      expect(result.lines).toContain(
        `SKIP ${GROUP} ${skipped} (an earlier proof in this group failed)`
      )
    );
    expect(result.lines).toContain(`PASS ${GROUP} ${CLEANUP}`);
    expect(
      currentStub()
        .simCooks()
        .every(c => c.status === 'completed')
    ).toBe(true);
    expect(currentStub().phoneIds()).toEqual([]);
  };
  const acknowledges = () =>
    currentStub().requests.filter(
      r =>
        r.method === 'POST' && /^\/api\/cooks\/[^/]+\/milestones\/[^/]+\/acknowledge$/.test(r.path)
    );

  it('the Milestone sits under the simulated Food 1, so the cook starts with it already met', () => {
    const sim = simReading(TWIN_TIMESTAMP);
    expect(CUT_FOOD_PORT).toBe(1);
    expect(MILESTONE_TEMPERATURE).toBeLessThanOrEqual(sim.food1Temp);
  });

  it('(a) passes: the Milestone is reached at the second reading, acknowledged with its Smoker Target applied, and kept when stopped', async () => {
    const result = await runMilestone();

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    STEPS.forEach(step => expect(result.lines).toContain(`PASS ${GROUP} ${step}`));
    expect(
      result.lines.filter(line => line.startsWith('METRIC milestone-reached-ms '))
    ).toHaveLength(1);
    expect(
      result.lines.filter(line => line.startsWith('METRIC alert-token-gone-ms '))
    ).toHaveLength(1);
    // #244: the token went in a POST body only; GET and DELETE name its id.
    const phoneRequests = currentStub().requests.filter(r =>
      r.path.startsWith('/api/users/me/push-tokens')
    );
    expect(phoneRequests.map(r => `${r.method} ${r.path}`)).toEqual([
      'POST /api/users/me/push-tokens',
      'GET /api/users/me/push-tokens',
      'GET /api/users/me/push-tokens',
      `DELETE /api/users/me/push-tokens/${MADE_UP_PHONE_TOKEN_ID}`,
    ]);
    expect(currentStub().phoneIds()).toEqual([]);
    expect(currentStub().twinRuns).toEqual([
      ['--twin', '--count', '2', '--interval', '2s', '--timeout', '60s'],
      NO_FOOD_ARGS,
      FOOD_BACK_ARGS,
    ]);
    expect(result.lines.filter(line => line.startsWith('METRIC food-probe-lost-ms '))).toHaveLength(
      1
    );
    // #298: raised at the second reading without Food 1, cleared at the
    // second one with it.
    expect(currentStub().simAlarms()).toEqual([
      [
        {
          id: 'foodProbeLost:1:2026-11-19T17:16:30.000Z',
          kind: 'foodProbeLost',
          raisedAt: '2026-11-19T17:16:30.000Z',
          foodPort: 1,
          cutId: expect.stringMatching(/^[0-9a-f-]{36}$/),
          clearedAt: '2026-11-19T17:17:30.000Z',
        },
      ],
    ]);
    const starts = currentStub().requests.filter(
      r => r.method === 'POST' && r.path === '/api/cooks'
    );
    expect(starts).toHaveLength(1);
    expect(currentStub().simCooks()).toEqual([expect.objectContaining({ status: 'completed' })]);
    // #362: one acknowledge, of the started cook's Milestone, before the stop.
    const [acknowledge, ...more] = acknowledges();
    expect(more).toEqual([]);
    const stops = currentStub().requests.filter(
      r => r.method === 'POST' && /^\/api\/cooks\/[^/]+\/stop$/.test(r.path)
    );
    expect(currentStub().requests.indexOf(acknowledge)).toBeLessThan(
      currentStub().requests.indexOf(stops[stops.length - 1])
    );
  });

  it('(b) fails naming the 90 s cap when the reach is never recorded, and still stops the cook', async () => {
    const result = await runMilestone({ milestoneFault: 'never' });

    expectFailedAt(
      result,
      5,
      'the Milestone was not reached: not done within the 90 s cap; last saw cuts'
    );
    const polls = currentStub().requests.filter(
      r => r.method === 'GET' && /^\/api\/cooks\/[0-9a-f-]{36}$/.test(r.path)
    );
    // #949: a poll every 2 s before the cap; none starts at the cap itself.
    expect(polls).toHaveLength(90 / 2);
    expect(fakeClock.slept).toEqual(
      Array.from({ length: 90 / 2 }, () => MILESTONE_POLL.intervalMs)
    );
    expect(acknowledges()).toEqual([]);
  });

  it('(b) fails when the Milestone is recorded at the first reading, not the second', async () => {
    const result = await runMilestone({ milestoneFault: 'first-reading' });

    expectFailedAt(
      result,
      5,
      `the Milestone was reached at "${TWIN_TIMESTAMP}", not at the second reading's timestamp ` +
        TWIN_SECOND_TIMESTAMP
    );
  });

  it('(c) fails with the exit code when simdevice exits 1, and still stops the cook', async () => {
    const result = await runMilestone({}, 'exit1');

    expectFailedAt(result, 4, 'simdevice exited 1, expected 0');
  });

  it('(b) #244: fails naming the 60 s cap when the made-up token is never deleted, and still removes it', async () => {
    const result = await runMilestone({ alertFault: 'kept' });

    expectFailedAt(
      result,
      6,
      'the made-up token was still registered after the Milestone was reached: the Notification did not reach Apple, or Apple did not answer BadDeviceToken: not done within the 60 s cap'
    );
    expect(fakeClock.slept).toEqual(
      Array.from(
        { length: TOKEN_GONE_POLL.capMs / TOKEN_GONE_POLL.intervalMs },
        () => TOKEN_GONE_POLL.intervalMs
      )
    );
  });

  it('(b) #362: fails when the acknowledge leaves the Milestone reached, and still stops the cook', async () => {
    const result = await runMilestone({ acknowledgeFault: 'still-reached' });

    expectFailedAt(result, 7, 'the Milestone is "reached" with acknowledgedAt absent');
  });

  it("(b) #362: fails when the acknowledge does not apply the Milestone's Smoker Target", async () => {
    const result = await runMilestone({ acknowledgeFault: 'no-smoker-target' });

    expectFailedAt(
      result,
      7,
      `the cook's smokerTarget is absent, not the Milestone's ${MILESTONE_SMOKER_TARGET}`
    );
  });

  it("#298: the lost run drops the Cut's Food Port for 30 s and the return run sends it", () => {
    expect(FOOD_PROBE_LOST_MS).toBe(30 * 1000);
    expect(NO_FOOD_ARGS.slice(0, 5)).toEqual(['--twin', '--count', '2', '--interval', '30s']);
    expect(NO_FOOD_ARGS.slice(5, 7)).toEqual(['--no-food', String(CUT_FOOD_PORT)]);
    expect(FOOD_BACK_ARGS).not.toContain('--no-food');
  });

  it('(b) #298: fails naming the 90 s cap when no Food Probe Lost Alarm is raised, and still stops the cook', async () => {
    const result = await runMilestone({ foodProbeFault: 'never' });

    expectFailedAt(
      result,
      9,
      'no Food Probe Lost Alarm was raised: not done within the 90 s cap; last saw last alarms'
    );
    expect(fakeClock.slept.filter(ms => ms === FOOD_PROBE_POLL.intervalMs)).toHaveLength(
      FOOD_PROBE_POLL.capMs / FOOD_PROBE_POLL.intervalMs
    );
  });

  it('(b) #298: fails when the Alarm is raised at the first reading without the Food Port, not 30 s later', async () => {
    const result = await runMilestone({ foodProbeFault: 'first-reading' });

    expectFailedAt(
      result,
      9,
      'the Alarm was raised at "2026-11-19T17:16:00.000Z", not at the timestamp of the first ' +
        'reading 30 s after the first one without Food 1, 2026-11-19T17:16:30.000Z'
    );
  });

  it('(b) #298: fails naming the 90 s cap when the Alarm never clears, and still stops the cook', async () => {
    const result = await runMilestone({ foodProbeFault: 'not-cleared' });

    expectFailedAt(
      result,
      10,
      'the Food Probe Lost Alarm was not cleared: not done within the 90 s cap; last saw last alarms'
    );
  });

  it('(b) #298: fails when the Alarm clears at the first reading back, not the second', async () => {
    const result = await runMilestone({ foodProbeFault: 'cleared-first' });

    expectFailedAt(
      result,
      10,
      'the Alarm was cleared at "2026-11-19T17:17:00.000Z", not at the second reading\'s ' +
        'timestamp 2026-11-19T17:17:30.000Z'
    );
  });
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('milestone reached: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(milestoneGroup, 'milestone reached', [
    ['POST /cooks', 1, 1],
    ['GET /cooks', 2, 2],
    ['POST /cooks/{cookId}/stop', 2, 1],
    ['POST /devices/claim', 1, 1],
  ]);
});

/** #749: moved from the cooks lifecycle spec's suite-wide list of cook reads. */
describe('milestone-reached: its own cook reads (#749)', () => {
  it('(a) reads its own cook by id three times, as the owner', async () => {
    const result = await runAgainstStub({}, 'ok', [milestoneGroup]);

    expect(result.failures).toEqual([]);
    const reads = currentStub()
      .requests.filter(r => r.method === 'GET' && /^\/api\/cooks\/[^/?]+$/.test(r.path))
      .map(r => ({
        id: decodeURIComponent(r.path.slice('/api/cooks/'.length)),
        owner: r.authorization === `Bearer ${TOKEN}`,
      }));
    // Until its Milestone is reached; #298: then until its Food Probe Lost
    // Alarm is raised, and until it clears.
    expect(reads).toEqual([
      { id: expect.stringMatching(/^[0-9a-f-]{36}$/), owner: true },
      { id: reads[0]?.id, owner: true },
      { id: reads[0]?.id, owner: true },
    ]);
  });
});
