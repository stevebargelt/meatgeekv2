/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import { ProofFailure } from './lib/proof';
import { runAcceptance } from './lib/runner';
import { CONNECT_TIMEOUT_MS, within } from './lib/signalr';
import isolationGroup, { ISOLATION_WAIT } from './proofs/signalr-isolation.proof';
import liveGroup, { LIVE_WAIT } from './proofs/signalr-live-temperature.proof';
import roundtripGroup from './proofs/telemetry-roundtrip.proof';
import temperaturesGroup from './proofs/temperatures.proof';
import usersGroup from './proofs/users.proof';
import {
  FakeClock,
  PEER_TOKEN,
  TOKEN,
  dpsEnv,
  drainEvents,
  fakeClock,
  currentStub,
  installStubHarness,
  run,
  runAgainstStub,
  setDeviceScriptsDir,
  setStub,
  simEnv,
  startStub,
  writeFakeDeviceScripts,
} from './lib/stub-harness.testing';

installStubHarness();

describe('real-time waits, on the fake clock (HAR-120)', () => {
  it('within() rejects with "<what> did not finish in <ms> ms" when the fake time reaches the bound, not before', async () => {
    let outcome: unknown;
    const waiting = within(new Promise<never>(() => undefined), CONNECT_TIMEOUT_MS, 'start()').then(
      () => (outcome = 'resolved'),
      error => (outcome = error)
    );
    expect(fakeClock.deadlines()).toEqual([30_000]);

    fakeClock.advance(CONNECT_TIMEOUT_MS - 1);
    await drainEvents();
    expect(outcome).toBeUndefined();

    fakeClock.advance(1);
    await waiting;
    expect(outcome).toBeInstanceOf(ProofFailure);
    expect((outcome as Error).message).toBe('start() did not finish in 30000 ms');
  });

  it('within() cancels its deadline when the promise settles first', async () => {
    await expect(within(Promise.resolve('done'), CONNECT_TIMEOUT_MS, 'stop()')).resolves.toBe(
      'done'
    );
    expect(fakeClock.deadlines()).toEqual([]);
  });

  it('a request still unanswered at the 60 s per-request limit fails, naming the limit and the route', async () => {
    setStub(await startStub({ holdRoute: 'GET /users/me' }));
    const lines: string[] = [];
    const running = runAcceptance({
      env: {
        ACCEPTANCE_BASE_URL: currentStub().baseUrl,
        ACCEPTANCE_BEARER_TOKEN: TOKEN,
        ACCEPTANCE_PEER_BEARER_TOKEN: PEER_TOKEN,
        ...simEnv(),
      },
      write: line => lines.push(line),
      groups: [
        {
          name: 'held',
          create: () => [
            {
              name: 'GET /users/me never answers',
              run: async api => {
                await api.request({ method: 'GET', path: '/users/me' });
              },
            },
          ],
        },
      ],
    });
    await currentStub().whenHeld();
    expect(fakeClock.deadlines()).toEqual([60_000]);
    fakeClock.advance(60_000);
    const result = await running;

    expect(result.failures).toEqual([
      'FAIL held › GET /users/me never answers — GET /users/me → no response: ' +
        "the response did not finish in 60000 ms (the runner's per-request limit)",
    ]);
    expect(fakeClock.deadlines()).toEqual([]);
  });

  it('#688: a request that fails after a simdevice run ended alongside it is attributed to the request, not the run', async () => {
    setStub(await startStub({ holdRoute: 'GET /users/me' }));
    setDeviceScriptsDir(writeFakeDeviceScripts());
    let runEnded: () => void = () => undefined;
    const ended = new Promise<void>(resolve => {
      runEnded = resolve;
    });
    const running = runAcceptance({
      env: {
        ACCEPTANCE_BASE_URL: currentStub().baseUrl,
        ACCEPTANCE_BEARER_TOKEN: TOKEN,
        ACCEPTANCE_PEER_BEARER_TOKEN: PEER_TOKEN,
        ...simEnv(),
      },
      write: () => undefined,
      groups: [
        {
          name: 'alongside',
          create: () => [
            {
              name: 'GET /users/me fails after simdevice ends',
              run: async api => {
                const held = api.request({ method: 'GET', path: '/users/me' });
                await api.runSimDevice(['--count', '1']);
                runEnded();
                await held;
              },
            },
          ],
        },
      ],
    });
    await currentStub().whenHeld();
    await ended;
    fakeClock.advance(60_000);
    const result = await running;

    expect(result.failures).toEqual([
      'FAIL alongside › GET /users/me fails after simdevice ends — GET /users/me → no response: ' +
        "the response did not finish in 60000 ms (the runner's per-request limit)",
    ]);
  });

  it('a finished request leaves no deadline behind', async () => {
    setStub(await startStub());
    const result = await run(
      {
        ACCEPTANCE_BASE_URL: currentStub().baseUrl,
        ACCEPTANCE_BEARER_TOKEN: TOKEN,
        ACCEPTANCE_PEER_BEARER_TOKEN: PEER_TOKEN,
        ...simEnv(),
      },
      [usersGroup]
    );

    expect(result.failures).toEqual([]);
    expect(fakeClock.deadlines()).toEqual([]);
  });

  it('a simdevice send still running at the 120 s limit is killed and fails naming the limit', async () => {
    const running = runAgainstStub({}, 'hang', [roundtripGroup]);
    await fakeClock.armed(120_000);
    fakeClock.advance(120_000);
    const result = await running;

    expect(result.failures).toEqual([
      'FAIL telemetry round-trip › simdevice --count 1 sends one reading through IoT Hub — ' +
        'simdevice → exit killed: simdevice did not exit within its 120000 ms limit and was ' +
        'killed, expected exit 0',
    ]);
  });

  it('HAR-140: a device script still running at the 300 s limit is killed, and the cleanup still runs', async () => {
    setStub(await startStub());
    setDeviceScriptsDir(writeFakeDeviceScripts('enrol-device.sh'));
    const running = run(
      {
        ACCEPTANCE_BASE_URL: currentStub().baseUrl,
        ACCEPTANCE_BEARER_TOKEN: TOKEN,
        ACCEPTANCE_PEER_BEARER_TOKEN: PEER_TOKEN,
        ...simEnv(),
        ...dpsEnv,
      },
      [temperaturesGroup]
    );
    await fakeClock.armed(300_000);
    fakeClock.advance(300_000);
    const result = await running;

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatch(
      /^FAIL temperatures › a fresh device acceptance-temp-<runId> is enrolled through DPS — enrol-device\.sh → exit killed: enrol-device\.sh for acceptance-temp-\S+ did not exit within its 300000 ms limit and was killed$/
    );
    expect(result.lines).toContain(
      'PASS temperatures › always: acceptance-temp-<runId> is released and its enrollment and hub identity deleted'
    );
    expect(currentStub().scriptRuns.map(r => r.script)).toEqual(['delete-device.sh']);
  });

  it('the live-temperature wait gives up at exactly its 90 s cap', async () => {
    const result = await runAgainstStub({ livePush: 'never' }, 'ok', [liveGroup]);

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(
      'nothing within the 90 s cap; the connection is Connected'
    );
    expect(fakeClock.slept).toEqual([LIVE_WAIT.capMs]);
    expect(fakeClock.now()).toBe(FakeClock.EPOCH + 90_000);
  });

  it('the isolation owner wait gives up at exactly its 90 s cap, before any grace', async () => {
    const result = await runAgainstStub({ livePush: 'never' }, 'ok', [isolationGroup]);

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(
      'nothing within the 90 s cap; the owner connection is Connected'
    );
    expect(fakeClock.slept).toEqual([ISOLATION_WAIT.capMs]);
  });
});
