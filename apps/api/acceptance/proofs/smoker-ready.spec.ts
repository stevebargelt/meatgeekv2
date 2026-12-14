/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import { randomUUID } from 'crypto';
import { within } from '../lib/signalr';
import { MADE_UP_PHONE_TOKEN_ID, TOKEN_GONE_POLL } from '../lib/notification-steps';
import smokerReadyGroup, {
  FIRST_SMOKER_TARGET,
  NEW_SMOKER_TARGET,
  SIMDEVICE_ARGS as SMOKER_READY_SIMDEVICE_ARGS,
  ALARM_POLL,
  EXCURSION_ARGS as SMOKER_EXCURSION_ARGS,
  OUT_OF_RANGE_MS,
  OUT_OF_RANGE_SMOKER,
  RETURN_ARGS as SMOKER_RETURN_ARGS,
  SMOKER_RANGE,
  SMOKER_READY_POLL,
} from './smoker-ready.proof';
import {
  FakeMode,
  PEER_TOKEN,
  Run,
  SIM_DEVICE,
  STUB_DEFAULT_SMOKER_RANGE,
  StubOptions,
  TOKEN,
  TWIN_SECOND_TIMESTAMP,
  TWIN_TIMESTAMP,
  fakeClock,
  currentStub,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  runAgainstStub,
  setStub,
  startStub,
  stub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('smoker ready (#370, against the stub and a fake simdevice)', () => {
  const GROUP = 'smoker ready ›';
  const STEPS = [
    'POST /devices/claim claims the simulated device for the owner',
    'any cook already active on the simulated device is stopped',
    'POST /users/me/push-tokens registers a made-up phone token, and GET lists it by its id',
    'POST /cooks with Smoker Target 225 °F starts a cook with Smoker Ready pending: 201',
    'PUT /cooks/{cookId}/smoker-range sets the Smoker Range to ±25 °F: 200',
    'PUT /cooks/{cookId}/smoker-target changes the Smoker Target to 300 °F and keeps the first in its history: 200',
    'simdevice --twin --count 2 --smoker 300 applies the cook and sends two readings tagged with it',
    'GET /cooks/{cookId} shows Smoker Ready for 300 °F at the second reading',
    'GET /users/me/push-tokens no longer lists the made-up token: Apple answered the Smoker Ready Notification BadDeviceToken',
    'simdevice --twin --count 6 --interval 30s --smoker 350 keeps the Smoker out of Range for 2 minutes',
    'GET /cooks/{cookId} shows a Smoker out of Range Alarm raised 2 minutes into the excursion',
    'POST /cooks/{cookId}/alarms/{alarmId}/acknowledge acknowledges the Alarm, which stays open: 200',
    'simdevice --twin --count 2 --smoker 300 brings the Smoker back in Range, and GET /cooks/{cookId} shows the Alarm cleared at the second reading',
    'POST /cooks/{cookId}/stop stops the cook: 200, and it keeps its Smoker Target history, Smoker Ready and Alarm',
    'no cook is left active on the simulated device, and no made-up token is registered',
  ];
  const CLEANUP = STEPS[STEPS.length - 1];
  const runSmokerReady = (options: StubOptions = {}, mode: FakeMode = 'ok') =>
    runAgainstStub(options, mode, [smokerReadyGroup]);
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
  const smokerEdits = () =>
    currentStub()
      .requests.filter(
        r => r.method === 'PUT' && /^\/api\/cooks\/[^/]+\/smoker-(target|range)$/.test(r.path)
      )
      .map(r => r.path.replace(/^\/api\/cooks\/[^/]+\//, ''));

  it("the readings sit outside the first Smoker Target's range and inside the new one's", () => {
    expect(Math.abs(NEW_SMOKER_TARGET - FIRST_SMOKER_TARGET)).toBeGreaterThan(SMOKER_RANGE);
    // The stub's default range would take them in: the proof must set its own.
    expect(Math.abs(NEW_SMOKER_TARGET - FIRST_SMOKER_TARGET)).toBeLessThanOrEqual(
      STUB_DEFAULT_SMOKER_RANGE
    );
    expect(SMOKER_READY_SIMDEVICE_ARGS).toEqual([
      '--twin',
      '--count',
      '2',
      '--interval',
      '2s',
      '--smoker',
      String(NEW_SMOKER_TARGET),
      '--timeout',
      '60s',
    ]);
  });

  it('(a) passes: Smoker Ready fires for the changed Smoker Target at the second reading, its Notification is sent, and the stopped cook keeps both', async () => {
    const result = await runSmokerReady();

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    STEPS.forEach(step => expect(result.lines).toContain(`PASS ${GROUP} ${step}`));
    expect(result.lines.filter(line => line.startsWith('METRIC smoker-ready-ms '))).toHaveLength(1);
    expect(
      result.lines.filter(line => line.startsWith('METRIC smoker-ready-token-gone-ms '))
    ).toHaveLength(1);
    expect(result.lines.filter(line => line.startsWith('METRIC smoker-alarm-ms '))).toHaveLength(1);
    expect(smokerEdits()).toEqual(['smoker-range', 'smoker-target']);
    expect(currentStub().twinRuns).toEqual([
      SMOKER_READY_SIMDEVICE_ARGS,
      SMOKER_EXCURSION_ARGS,
      SMOKER_RETURN_ARGS,
    ]);
    expect(currentStub().phoneIds()).toEqual([]);
    expect(currentStub().simCooks()).toEqual([expect.objectContaining({ status: 'completed' })]);
    // #296: raised at the fifth reading (2 minutes after the first),
    // acknowledged at the server's clock, cleared at the second back inside.
    expect(currentStub().simAlarms()).toEqual([
      [
        {
          id: 'smokerOutOfRange:2026-11-19T16:48:00.000Z',
          kind: 'smokerOutOfRange',
          raisedAt: '2026-11-19T16:48:00.000Z',
          temperature: OUT_OF_RANGE_SMOKER,
          acknowledgedAt: expect.any(String),
          clearedAt: '2026-11-19T16:49:30.000Z',
        },
      ],
    ]);
    expect(
      currentStub()
        .requests.filter(r => r.path.includes('/alarms/'))
        .map(r => `${r.method} ${r.path.replace(/^\/api\/cooks\/[^/]+\//, '')}`)
    ).toEqual([
      `POST alarms/${encodeURIComponent('smokerOutOfRange:2026-11-19T16:48:00.000Z')}/acknowledge`,
    ]);
    // The token goes in a POST body only; GET and DELETE name its id.
    expect(
      currentStub()
        .requests.filter(r => r.path.startsWith('/api/users/me/push-tokens'))
        .map(r => `${r.method} ${r.path}`)
    ).toEqual([
      'POST /api/users/me/push-tokens',
      'GET /api/users/me/push-tokens',
      'GET /api/users/me/push-tokens',
      `DELETE /api/users/me/push-tokens/${MADE_UP_PHONE_TOKEN_ID}`,
    ]);
  });

  it('(b) fails naming the 90 s cap when Smoker Ready never fires, and still stops the cook', async () => {
    const result = await runSmokerReady({ smokerReadyFault: 'never' });

    expectFailedAt(
      result,
      7,
      'Smoker Ready was not ready: not done within the 90 s cap; last saw smokerReady'
    );
    const polls = currentStub().requests.filter(
      r => r.method === 'GET' && /^\/api\/cooks\/[0-9a-f-]{36}$/.test(r.path)
    );
    // #949: a poll every 2 s before the cap; none starts at the cap itself.
    expect(polls).toHaveLength(90 / 2);
    expect(fakeClock.slept).toEqual(
      Array.from({ length: 90 / 2 }, () => SMOKER_READY_POLL.intervalMs)
    );
  });

  it('(b) fails when the rule judges the readings against the first Smoker Target, not the changed one', async () => {
    const result = await runSmokerReady({ smokerReadyFault: 'old-target' });

    expectFailedAt(result, 7, 'Smoker Ready was not ready: not done within the 90 s cap');
  });

  it('(b) fails when Smoker Ready is recorded at the first reading, not the second', async () => {
    const result = await runSmokerReady({ smokerReadyFault: 'first-reading' });

    expectFailedAt(
      result,
      7,
      `Smoker Ready is ready at "${TWIN_TIMESTAMP}", not at the second reading's timestamp ` +
        TWIN_SECOND_TIMESTAMP
    );
  });

  it('(b) fails when the new Smoker Target replaces the history instead of joining it', async () => {
    const result = await runSmokerReady({ smokerEditFault: 'history-replaced' });

    expectFailedAt(result, 5, 'the cook\'s smokerTargets are [{"temperature":300');
    expect(currentStub().twinRuns).toEqual([]);
  });

  it('(b) fails when the range answers 200 without changing', async () => {
    const result = await runSmokerReady({ smokerEditFault: 'range-ignored' });

    expectFailedAt(
      result,
      4,
      `the cook's smokerRange is ${STUB_DEFAULT_SMOKER_RANGE}, not ${SMOKER_RANGE}`
    );
    expect(smokerEdits()).toEqual(['smoker-range']);
  });

  it.each([
    ['range-refused', 4, ['smoker-range']],
    ['target-refused', 5, ['smoker-range', 'smoker-target']],
  ] as const)(
    '(b) fails on the status when %s, and still stops the cook',
    async (fault, step, edits) => {
      const result = await runSmokerReady({ smokerEditFault: fault });

      expectFailedAt(result, step, 'expected 200, got 409 (COOK_NOT_ACTIVE)');
      expect(smokerEdits()).toEqual(edits);
      expect(currentStub().twinRuns).toEqual([]);
    }
  );

  it('(c) fails with the exit code when simdevice exits 1, and still stops the cook', async () => {
    const result = await runSmokerReady({}, 'exit1');

    expectFailedAt(result, 6, 'simdevice exited 1, expected 0');
  });

  it('(b) fails naming the 60 s cap when the made-up token is never deleted, and still removes it', async () => {
    const result = await runSmokerReady({ alertFault: 'kept' });

    expectFailedAt(
      result,
      8,
      'the made-up token was still registered after Smoker Ready: the Notification did not reach Apple, or Apple did not answer BadDeviceToken: not done within the 60 s cap'
    );
    expect(fakeClock.slept).toEqual(
      Array.from(
        { length: TOKEN_GONE_POLL.capMs / TOKEN_GONE_POLL.intervalMs },
        () => TOKEN_GONE_POLL.intervalMs
      )
    );
  });

  it('#296: the excursion is outside the new Smoker Target ± Smoker Range and the return inside, 2 minutes apart', () => {
    expect(Math.abs(OUT_OF_RANGE_SMOKER - NEW_SMOKER_TARGET)).toBeGreaterThan(SMOKER_RANGE);
    expect(OUT_OF_RANGE_MS).toBe(2 * 60 * 1000);
    expect(SMOKER_EXCURSION_ARGS.slice(0, 5)).toEqual([
      '--twin',
      '--count',
      '6',
      '--interval',
      '30s',
    ]);
    expect(SMOKER_RETURN_ARGS).toContain(String(NEW_SMOKER_TARGET));
  });

  it('(b) #296: fails naming the 90 s cap when no Alarm is raised, and still stops the cook', async () => {
    const result = await runSmokerReady({ alarmFault: 'never' });

    expectFailedAt(
      result,
      10,
      'no Alarm was raised: not done within the 90 s cap; last saw last alarms'
    );
    expect(fakeClock.slept.filter(ms => ms === ALARM_POLL.intervalMs)).toHaveLength(
      ALARM_POLL.capMs / ALARM_POLL.intervalMs
    );
  });

  it('(b) #296: fails when the Alarm is raised at the last reading, not 2 minutes into the excursion', async () => {
    const result = await runSmokerReady({ alarmFault: 'last-reading' });

    expectFailedAt(
      result,
      10,
      'the Alarm was raised at "2026-11-19T16:48:30.000Z", not at the timestamp of the first ' +
        'reading 2 minutes into the excursion, 2026-11-19T16:48:00.000Z'
    );
  });

  it('(b) #296: fails when the acknowledge answers 200 without acknowledging', async () => {
    const result = await runSmokerReady({ alarmAcknowledgeFault: 'ignored' });

    expectFailedAt(result, 11, 'after the acknowledge, not acknowledged and open');
  });

  it('(b) #296: fails on the status when the acknowledge answers 404', async () => {
    const result = await runSmokerReady({ alarmAcknowledgeFault: 'refused' });

    expectFailedAt(result, 11, 'expected 200, got 404 (NOT_FOUND)');
  });

  it('(b) #296: fails naming the 90 s cap when the Alarm never clears, and still stops the cook', async () => {
    const result = await runSmokerReady({ alarmFault: 'not-cleared' });

    expectFailedAt(
      result,
      12,
      'the Alarm was not cleared: not done within the 90 s cap; last saw last alarms'
    );
  });
});

describe('the stub stands in for PUT /cooks/{cookId}/smoker-target and smoker-range (#370)', () => {
  const put = (path: string, body: unknown, token = TOKEN) =>
    fetch(`${currentStub().baseUrl}${path}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const startCook = async (smokerTarget?: number, deviceId = SIM_DEVICE) => {
    const id = randomUUID();
    const response = await fetch(`${currentStub().baseUrl}/cooks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, name: 'stub check', deviceId, smokerTarget }),
    });
    expect(response.status).toBe(201);
    return id;
  };

  beforeEach(async () => {
    setStub(await startStub({ allowAnyDevice: true }));
  });

  it('refuses a body the route refuses: 400 VALIDATION_ERROR', async () => {
    const id = await startCook(225);
    for (const [route, body] of [
      ['smoker-target', { smokerTarget: 0 }],
      ['smoker-target', { smokerTarget: 1001 }],
      ['smoker-target', { smokerTarget: 300, smokerRange: 10 }],
      ['smoker-target', { smokerRange: 10 }],
      ['smoker-range', { smokerRange: 0 }],
      ['smoker-range', { smokerRange: 201 }],
      ['smoker-range', { smokerRange: '25' }],
    ] as const) {
      const response = await put(`/cooks/${id}/${route}`, body);
      expect([
        route,
        response.status,
        ((await response.json()) as { error: string }).error,
      ]).toEqual([route, 400, 'VALIDATION_ERROR']);
    }
  });

  it("answers 404 for another caller's or an unknown cook, and 409 for a stopped one", async () => {
    const id = await startCook(225);
    expect(
      (await put(`/cooks/${id}/smoker-target`, { smokerTarget: 300 }, PEER_TOKEN)).status
    ).toBe(404);
    expect((await put(`/cooks/${randomUUID()}/smoker-range`, { smokerRange: 30 })).status).toBe(
      404
    );
    await fetch(`${currentStub().baseUrl}/cooks/${id}/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    const stopped = await put(`/cooks/${id}/smoker-target`, { smokerTarget: 300 });
    expect(stopped.status).toBe(409);
    expect(((await stopped.json()) as { error: string }).error).toBe('COOK_NOT_ACTIVE');
  });

  it("answers 403 DEVICE_NOT_OWNED and changes nothing when the caller no longer owns the cook's device", async () => {
    // update-cook-smoker.ts checks ownership after the 409: a cook on a device
    // the owner does not hold (allowAnyDevice let it start) stands in for one
    // whose device was released.
    const id = await startCook(225, 'not-the-owners-device');
    for (const [route, body] of [
      ['smoker-target', { smokerTarget: 300 }],
      ['smoker-range', { smokerRange: 30 }],
    ] as const) {
      const response = await put(`/cooks/${id}/${route}`, body);
      expect([
        route,
        response.status,
        ((await response.json()) as { error: string }).error,
      ]).toEqual([route, 403, 'DEVICE_NOT_OWNED']);
    }
    const cook = (await (
      await fetch(`${currentStub().baseUrl}/cooks/${id}`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      })
    ).json()) as { smokerTarget: number; smokerRange: number };
    expect([cook.smokerTarget, cook.smokerRange]).toEqual([225, STUB_DEFAULT_SMOKER_RANGE]);
  });

  it('a new Smoker Target joins the history and makes Smoker Ready pending; the value already set and a new range change neither', async () => {
    const id = await startCook(225);
    const same = (await (
      await put(`/cooks/${id}/smoker-target`, { smokerTarget: 225 })
    ).json()) as {
      smokerTargets: Array<{ temperature: number }>;
    };
    expect(same.smokerTargets.map(t => t.temperature)).toEqual([225]);
    const changed = (await (
      await put(`/cooks/${id}/smoker-target`, { smokerTarget: 300 })
    ).json()) as {
      smokerTarget: number;
      smokerTargets: Array<{ temperature: number }>;
      smokerReady: { state: string };
    };
    expect(changed.smokerTarget).toBe(300);
    expect(changed.smokerTargets.map(t => t.temperature)).toEqual([225, 300]);
    expect(changed.smokerReady).toEqual({ state: 'pending' });
    const ranged = (await (await put(`/cooks/${id}/smoker-range`, { smokerRange: 30 })).json()) as {
      smokerRange: number;
      smokerTargets: Array<{ temperature: number }>;
    };
    expect(ranged.smokerRange).toBe(30);
    expect(ranged.smokerTargets.map(t => t.temperature)).toEqual([225, 300]);
  });
});

describe('the stub stands in for POST /cooks/{cookId}/alarms/{alarmId}/acknowledge (#296)', () => {
  const acknowledge = (cookId: string, alarmId: string, token = TOKEN) =>
    fetch(
      `${currentStub().baseUrl}/cooks/${cookId}/alarms/${encodeURIComponent(alarmId)}/acknowledge`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      }
    );
  const startCook = async (deviceId = SIM_DEVICE) => {
    const id = randomUUID();
    const response = await fetch(`${currentStub().baseUrl}/cooks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, name: 'stub check', deviceId, smokerTarget: 225 }),
    });
    expect(response.status).toBe(201);
    return id;
  };
  const answer = async (response: Response) => [
    response.status,
    ((await response.json()) as { error: string }).error,
  ];

  beforeEach(async () => {
    setStub(await startStub({ allowAnyDevice: true }));
  });

  it("answers in acknowledge-alarm.ts's order: 404 for another caller's or an unknown cook, 409 for a stopped one, 403 for a device the caller no longer owns, then 404 for an unknown Alarm", async () => {
    const id = await startCook();
    expect(await answer(await acknowledge(id, 'smokerOutOfRange:x', PEER_TOKEN))).toEqual([
      404,
      'NOT_FOUND',
    ]);
    expect(await answer(await acknowledge(randomUUID(), 'smokerOutOfRange:x'))).toEqual([
      404,
      'NOT_FOUND',
    ]);
    // The device is checked before the Alarm, as the handler does.
    const unowned = await startCook('not-the-owners-device');
    expect(await answer(await acknowledge(unowned, 'smokerOutOfRange:x'))).toEqual([
      403,
      'DEVICE_NOT_OWNED',
    ]);
    expect(await answer(await acknowledge(id, 'smokerOutOfRange:x'))).toEqual([404, 'NOT_FOUND']);
    await fetch(`${currentStub().baseUrl}/cooks/${id}/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(await answer(await acknowledge(id, 'smokerOutOfRange:x'))).toEqual([
      409,
      'COOK_NOT_ACTIVE',
    ]);
  });
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('smoker ready: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(smokerReadyGroup, 'smoker ready', [
    ['POST /cooks', 1, 1],
    ['GET /cooks', 2, 2],
    ['POST /cooks/{cookId}/stop', 2, 1],
    ['POST /devices/claim', 1, 1],
  ]);
});

/** #749: moved from the cooks lifecycle spec's suite-wide list of cook reads. */
describe('smoker-ready: its own cook reads (#749)', () => {
  it('(a) reads its own cook by id three times, as the owner', async () => {
    const result = await runAgainstStub({}, 'ok', [smokerReadyGroup]);

    expect(result.failures).toEqual([]);
    const reads = currentStub()
      .requests.filter(r => r.method === 'GET' && /^\/api\/cooks\/[^/?]+$/.test(r.path))
      .map(r => ({
        id: decodeURIComponent(r.path.slice('/api/cooks/'.length)),
        owner: r.authorization === `Bearer ${TOKEN}`,
      }));
    // #370: until Smoker Ready fires; #296: then until its Alarm is raised,
    // and until it clears.
    expect(reads).toEqual([
      { id: expect.stringMatching(/^[0-9a-f-]{36}$/), owner: true },
      { id: reads[0]?.id, owner: true },
      { id: reads[0]?.id, owner: true },
    ]);
  });
});
