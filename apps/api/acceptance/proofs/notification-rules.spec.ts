/** #883: the notification-rules group against the stub, a fake simdevice and the fake clock (lib/stub-harness.testing.ts). */
import { MADE_UP_PHONE_TOKEN_ID, TOKEN_GONE_POLL } from '../lib/notification-steps';
import notificationRulesGroup, {
  AFTER_ACK_QUIET_MS,
  ALARM_FIRST_POLL,
  ALARM_REPEAT_POLL,
  COOK_POLL,
  DIP_SMOKER,
  HEARD_EVERY_MS,
  LONG_STEP_S,
  MIN_REPEAT_GAP_MS,
  OUT_OF_RANGE_SMOKER,
  QUIET_MS,
  RAISED_SMOKER_TARGET,
  SHORT_STEP_S,
  SMOKER_RANGE,
  SMOKER_TARGET,
  WARMING_SMOKER,
  stampedArgs,
} from './notification-rules.proof';
import {
  Run,
  STUB_DEVICE_SILENT_AFTER_MS,
  StubOptions,
  currentStub,
  fakeClock,
  installStubHarness,
  runAgainstStub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('notification rules (#883, against the stub and a fake simdevice)', () => {
  const GROUP = 'notification rules ›';
  const STEPS = [
    'the simulated device is the owner’s and no cook is active on it',
    'a cook starts at Smoker Target 225 °F ±25, and the made-up phone token is registered',
    '293.7: Smoker Ready sends its Notification: two readings inside make it ready and the token goes',
    '293.7: no second Smoker Ready after a short dip to 150 °F: the token, registered again, stays',
    '293.8: a Smoker Target raised to 300 °F warms up at 250 °F for over 2 minutes with no Smoker out of Range Alarm',
    '293.8: the raised Smoker Target sends a second Smoker Ready at 300 °F: the token goes',
    '293.9: two minutes at 350 °F raise a Smoker out of Range Alarm, and its Notification is sent: the token goes',
    '293.9: the unacknowledged Alarm’s Notification repeats 2 minutes later: the token, registered again, goes again',
    'POST /cooks/{cookId}/alarms/{alarmId}/acknowledge stops the repeats: 200, and the token, registered again, stays',
    'POST /cooks/{cookId}/stop stops the cook: 200',
    'no cook is left active on the simulated device, and no made-up token is registered',
  ];
  const CLEANUP = STEPS[STEPS.length - 1];
  const run = (options: StubOptions = {}) =>
    runAgainstStub(options, 'ok', [notificationRulesGroup]);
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

  it('every temperature is on the side of the Smoker Range its rule needs', () => {
    expect(Math.abs(DIP_SMOKER - SMOKER_TARGET)).toBeGreaterThan(SMOKER_RANGE);
    expect(Math.abs(WARMING_SMOKER - RAISED_SMOKER_TARGET)).toBeGreaterThan(SMOKER_RANGE);
    expect(Math.abs(OUT_OF_RANGE_SMOKER - RAISED_SMOKER_TARGET)).toBeGreaterThan(SMOKER_RANGE);
    // Six readings LONG_STEP_S apart span over the Alarm's 2 minutes.
    expect(5 * LONG_STEP_S * 1000).toBeGreaterThanOrEqual(2 * 60 * 1000);
    // The dip is shorter than the Alarm's 2 minutes.
    expect(2 * SHORT_STEP_S * 1000).toBeLessThan(2 * 60 * 1000);
    expect(stampedArgs(2, 225, '2026-12-11T00:00:00.000Z', 10)).toEqual([
      '--twin',
      '--count',
      '2',
      '--interval',
      '1s',
      '--start',
      '2026-12-11T00:00:00.000Z',
      '--step',
      '10s',
      '--smoker',
      '225',
      '--timeout',
      '60s',
    ]);
  });

  it('its live bounds are the ones in the Real-time waits table, and the repeat gap tells 2 minutes from 30 s', () => {
    expect(COOK_POLL).toEqual({ intervalMs: 2_000, capMs: 90_000 });
    expect(ALARM_FIRST_POLL).toEqual({ intervalMs: 2_000, capMs: 90_000 });
    expect(ALARM_REPEAT_POLL).toEqual({ intervalMs: 5_000, capMs: 210_000 });
    expect(QUIET_MS).toBe(90_000);
    expect(AFTER_ACK_QUIET_MS).toBe(180_000);
    // A repeat every 30 s (a tick) fails the gap; one every 2 minutes passes it.
    expect(MIN_REPEAT_GAP_MS).toBeGreaterThan(30_000 + ALARM_REPEAT_POLL.intervalMs);
    expect(MIN_REPEAT_GAP_MS).toBeLessThan(120_000 - 30_000 + 1);
    // The repeat's cap covers 2 minutes, a 30 s tick and the token's 60 s.
    expect(ALARM_REPEAT_POLL.capMs).toBeGreaterThanOrEqual(120_000 + 30_000 + 60_000);
    // Through 293.9's waits the Device is heard again before the Device
    // Silent Alarm (a 90 s Live window, then 2 minutes) could be raised,
    // even when the send falls just after a poll.
    expect(HEARD_EVERY_MS + ALARM_REPEAT_POLL.intervalMs).toBeLessThan(STUB_DEVICE_SILENT_AFTER_MS);
  });

  it('(a) passes: one Smoker Ready, none after a dip, a second for a raised target with no warm-up Alarm, and an Alarm that repeats until acknowledged', async () => {
    const result = await run();

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    STEPS.forEach(step => expect(result.lines).toContain(`PASS ${GROUP} ${step}`));
    expect(result.lines).toContain('METRIC alarm-repeat-gap-ms 120000');
    // Six runs, then one Reading at 350 °F a minute through 293.9's waits
    // (the repeat and the 180 s after the acknowledge), so the stub's Device
    // Silent rule raises no Alarm whose Notification would delete the token;
    // each run stamped after the one before.
    const runs = currentStub().twinRuns;
    const heard = ['1', `${SHORT_STEP_S}s`, String(OUT_OF_RANGE_SMOKER)];
    expect(runs.map(args => [args[2], args[8], args[10]])).toEqual([
      ['2', `${SHORT_STEP_S}s`, String(SMOKER_TARGET)],
      ['2', `${SHORT_STEP_S}s`, String(DIP_SMOKER)],
      ['3', `${SHORT_STEP_S}s`, String(SMOKER_TARGET)],
      ['6', `${LONG_STEP_S}s`, String(WARMING_SMOKER)],
      ['2', `${SHORT_STEP_S}s`, String(RAISED_SMOKER_TARGET)],
      ['6', `${LONG_STEP_S}s`, String(OUT_OF_RANGE_SMOKER)],
      heard,
      heard,
      heard,
      heard,
    ]);
    const starts = runs.map(args => Date.parse(args[6]));
    starts.slice(1).forEach((start, i) => expect(start).toBeGreaterThan(starts[i]));
    expect(currentStub().phoneIds()).toEqual([]);
    expect(currentStub().simCooks()).toEqual([expect.objectContaining({ status: 'completed' })]);
    const [alarms] = currentStub().simAlarms();
    expect(alarms).toHaveLength(1);
    expect(alarms[0]).toEqual(
      expect.objectContaining({
        kind: 'smokerOutOfRange',
        temperature: OUT_OF_RANGE_SMOKER,
        acknowledgedAt: expect.any(String),
      })
    );
    expect(
      currentStub()
        .requests.filter(r => r.method !== 'GET' && r.path.startsWith('/api/users/me/push-tokens'))
        .map(r => `${r.method} ${r.path}`)
    ).toEqual([
      'POST /api/users/me/push-tokens',
      'POST /api/users/me/push-tokens',
      'POST /api/users/me/push-tokens',
      'POST /api/users/me/push-tokens',
      'POST /api/users/me/push-tokens',
      `DELETE /api/users/me/push-tokens/${MADE_UP_PHONE_TOKEN_ID}`,
    ]);
  });

  it('(b) fails naming 293.7 when Smoker Ready sends no Notification', async () => {
    const result = await run({ notificationFault: 'ready-silent' });

    expectFailedAt(
      result,
      2,
      `293.7 Smoker Ready sends one Notification: the made-up token was still registered, so no Notification reached Apple: not done within the ${TOKEN_GONE_POLL.capMs / 1000} s cap`
    );
  });

  it('(b) fails naming 293.8 when the raised Smoker Target’s Smoker Ready sends no Notification', async () => {
    const result = await run({ notificationFault: 'raised-ready-silent' });

    expectFailedAt(
      result,
      5,
      `293.8 a raised Smoker Target sends a second Smoker Ready: the made-up token was still registered, so no Notification reached Apple: not done within the ${TOKEN_GONE_POLL.capMs / 1000} s cap`
    );
  });

  it('(b) fails naming 293.9 when the Alarm sends no Notification', async () => {
    const result = await run({ notificationFault: 'alarm-silent' });

    expectFailedAt(
      result,
      6,
      `293.9 the Smoker out of Range Alarm sends a Notification: the made-up token was still registered, so no Notification reached Apple: not done within the ${ALARM_FIRST_POLL.capMs / 1000} s cap`
    );
  });

  it('(b) fails naming 293.7 when Smoker Ready notifies again after a short dip', async () => {
    const result = await run({ notificationFault: 'ready-after-dip' });

    expectFailedAt(
      result,
      3,
      '293.7 Smoker Ready sends no second Notification after a short dip: the made-up token was deleted, so a Notification was sent'
    );
  });

  it('(b) fails naming 293.8 when warming up after a raised Smoker Target raises an Alarm', async () => {
    const result = await run({ notificationFault: 'warm-up-alarm' });

    expectFailedAt(
      result,
      4,
      '293.8 warming up after a raised Smoker Target raises no Smoker out of Range Alarm: the made-up token was deleted'
    );
  });

  it('(b) fails naming 293.9 when the Alarm Notification never repeats, after the bounded wait', async () => {
    const result = await run({ notificationFault: 'no-repeat' });

    expectFailedAt(
      result,
      7,
      `293.9 the Alarm Notification repeats every 2 minutes until acknowledged: the made-up token was still registered, so no Notification reached Apple: not done within the ${ALARM_REPEAT_POLL.capMs / 1000} s cap`
    );
  });

  it('(b) fails naming 293.9 when the Alarm Notification repeats sooner than 2 minutes', async () => {
    const result = await run({ notificationFault: 'early-repeat' });

    expectFailedAt(
      result,
      7,
      '293.9 the Alarm Notification repeats every 2 minutes until acknowledged: it repeated 30 s after the first, sooner than 90 s (2 minutes, less 30 s for seeing the first late)'
    );
  });

  it('(b) fails naming 293.9 when an acknowledged Alarm keeps repeating', async () => {
    const result = await run({ notificationFault: 'repeat-after-ack' });

    expectFailedAt(
      result,
      8,
      '293.9 an acknowledged Alarm stops repeating: the made-up token was deleted, so a Notification was sent'
    );
  });

  it('waits the live bounds on the fake clock: each quiet window and the after-acknowledge window in full', async () => {
    await run();

    const slept = fakeClock.slept.reduce((sum, ms) => sum + ms, 0);
    expect(slept).toBeGreaterThanOrEqual(2 * QUIET_MS + AFTER_ACK_QUIET_MS + 120_000);
  });
});
