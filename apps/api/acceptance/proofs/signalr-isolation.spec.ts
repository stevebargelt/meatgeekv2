/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import { within } from '../lib/signalr';
import isolationGroup, { ISOLATION_WAIT } from './signalr-isolation.proof';
import {
  PEER_SIGNALR_CLIENT_TOKEN,
  PEER_TOKEN,
  Run,
  SIGNALR_CLIENT_TOKEN,
  SIM_DEVICE,
  STALE_COOK_ID,
  TOKEN,
  fakeClock,
  currentStub,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  run,
  runAgainstStub,
  stub,
  summaryRow,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('signalr isolation (HAR-67, against the stub and a fake simdevice)', () => {
  const GROUP = 'signalr isolation ›';
  const STEPS = [
    'POST /devices/claim claims the simulated device for the owner',
    'the owner negotiates and connects, listening for temperature, cook_started and cook_stopped',
    'the peer: POST /negotiate?deviceId=<simulated device> returns 200 and its client connects',
    'the peer: GET /temperatures/current/<simulated device> is 404 DEVICE_NOT_FOUND',
    'the peer: POST /cooks on the simulated device is 403 DEVICE_NOT_OWNED',
    'simdevice --count 1 sends one reading through IoT Hub',
    'the owner receives the reading on temperature; the peer receives nothing in the grace window',
    'the owner stops any cook already active on the simulated device',
    'POST /cooks as the owner starts a cook on the simulated device and cook_started reaches the owner',
    'POST /cooks/{cookId}/stop stops it, cook_stopped reaches the owner, and the peer has received nothing',
    'both SignalR connections stop',
  ];
  const isolationFailures = (result: Run) =>
    result.failures.filter(line => line.startsWith(`FAIL ${GROUP}`));
  const metric = (result: Run, name: string) =>
    result.lines.filter(line => line.startsWith(`METRIC ${name} `));
  /** The isolation group's two connections, in the order the stub opened them:
   *  the first two `POST /client/negotiate` calls of the run. */
  /** The isolation group's two connections, the owner's then the peer's:
   *  the peer's is the run's only one, and the owner's opens just before it
   *  (HAR-142: the device release group opens one earlier). */
  const isolationConnections = () => {
    const negotiates = currentStub().signalRRequests.filter(
      r => r.method === 'POST' && r.path.startsWith('/client/negotiate')
    );
    const peer = negotiates.findIndex(
      r => r.authorization === `Bearer ${PEER_SIGNALR_CLIENT_TOKEN}`
    );
    expect(peer).toBeGreaterThan(0);
    return negotiates.slice(peer - 1, peer + 1);
  };
  /** Every SignalR connection the run opened was closed again (a DELETE each). */
  const expectEveryConnectionStopped = () => {
    const calls = currentStub().signalRRequests.map(r => `${r.method} ${r.path.split('?')[0]}`);
    const opened = calls.filter(call => call === 'POST /client/negotiate').length;
    expect(opened).toBeGreaterThan(0);
    expect(calls.filter(call => call === 'DELETE /client/')).toHaveLength(opened);
  };

  it('(a) passes: the owner gets the reading and both cook events, the peer nothing; prints both metrics', async () => {
    const result = await runAgainstStub({}, 'ok', [isolationGroup]);

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    STEPS.forEach(step => expect(result.lines).toContain(`PASS ${GROUP} ${step}`));
    expect(metric(result, 'isolation-peer-messages')).toEqual(['METRIC isolation-peer-messages 0']);
    // HAR-120: both grace windows ran their live 15 s on the fake clock. #749:
    // run alone; the device release group's window is in its own spec.
    expect(fakeClock.slept.filter(ms => ms === 15_000)).toHaveLength(2);
    const cookMetric = metric(result, 'signalr-cook-event-ms');
    expect(cookMetric).toHaveLength(1);
    expect(cookMetric[0]).toMatch(/^METRIC signalr-cook-event-ms \d+$/);

    // The peer negotiated with the simulated device in the query, with its own
    // token, and got its own SignalR token.
    const peerNegotiate = currentStub().requests.filter(
      r => r.method === 'POST' && r.path.startsWith('/api/negotiate')
    );
    expect(peerNegotiate.map(r => [r.path, r.authorization])).toContainEqual([
      `/api/negotiate?deviceId=${SIM_DEVICE}`,
      `Bearer ${PEER_TOKEN}`,
    ]);
    const [ownerConn, peerConn] = isolationConnections();
    expect(ownerConn.authorization).toBe(`Bearer ${SIGNALR_CLIENT_TOKEN}`);
    expect(peerConn.authorization).toBe(`Bearer ${PEER_SIGNALR_CLIENT_TOKEN}`);
    // The peer's two refused calls are labelled as the peer's.
    expect(
      result.lines.some(line =>
        /^\s+GET\s+\/temperatures\/current\/\{deviceId\} \(peer\)\s+404\s/.test(line)
      )
    ).toBe(true);
    expect(result.lines.some(line => /^\s+POST\s+\/cooks \(peer\)\s+403\s/.test(line))).toBe(true);
    expect(summaryRow(result.output, 'POST /cooks (peer)')).toMatch(/11\.43\s*$/);
    // The cook events went to the owner's one connection each.
    const isolationCooks = currentStub().cookPushes.filter(p => p.connections > 0);
    expect(isolationCooks.map(p => p.target)).toEqual(['cook_started', 'cook_stopped']);
    expect(isolationCooks.every(p => p.connections === 1)).toBe(true);
    expect(
      currentStub()
        .simCooks()
        .every(c => c.status === 'completed')
    ).toBe(true);
    expectEveryConnectionStopped();
    for (const secret of [SIGNALR_CLIENT_TOKEN, PEER_SIGNALR_CLIENT_TOKEN, TOKEN, PEER_TOKEN]) {
      expect(result.output).not.toContain(secret);
    }
    expect(result.output).not.toContain('/client/');
  });

  it('(a) stops a cook an earlier run left active on the simulated device before starting its own', async () => {
    // Only this group: the device twin group runs earlier and would stop it first.
    const result = await runAgainstStub({ simActiveCook: true }, 'ok', [isolationGroup]);

    expect(result.failures).toEqual([]);
    expect(
      currentStub().requests.some(
        r => r.method === 'POST' && r.path === `/api/cooks/${STALE_COOK_ID}/stop`
      )
    ).toBe(true);
    expect(currentStub().simCooks()).toHaveLength(2);
    expect(
      currentStub()
        .simCooks()
        .every(c => c.status === 'completed')
    ).toBe(true);
  });

  it('(b) fails naming the target when a temperature reaches the peer, and stops both connections', async () => {
    const result = await runAgainstStub({ peerLeak: 'temperature' });

    expect(result.exitCode).not.toBe(0);
    const failures = isolationFailures(result);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(`FAIL ${GROUP} ${STEPS[6]}`);
    expect(failures[0]).toContain(
      `LEAK: the peer, who does not own ${SIM_DEVICE}, received 3 message(s) by the reading`
    );
    // The replayed reading, the other device's and the sent one: all on temperature.
    expect(failures[0]).toContain(': temperature ×3');
    expect(metric(result, 'isolation-peer-messages')).toEqual(['METRIC isolation-peer-messages 3']);
    expect(metric(result, 'signalr-cook-event-ms')).toEqual([]);
    STEPS.slice(7).forEach(step => expect(result.output).toContain(`SKIP ${GROUP} ${step}`));
    expectEveryConnectionStopped();
    // Only this group failed: the other groups' connections are the owner's.
    expect(result.failures).toEqual(failures);
  });

  it('(b) fails naming the target when cook_started reaches the peer', async () => {
    const result = await runAgainstStub({ peerLeak: 'cook_started' });

    const failures = isolationFailures(result);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(`FAIL ${GROUP} ${STEPS[9]}`);
    expect(failures[0]).toContain('received 1 message(s) by cook_stopped');
    expect(failures[0]).toContain(': cook_started ×1');
    expect(metric(result, 'isolation-peer-messages')).toEqual(['METRIC isolation-peer-messages 1']);
    expect(result.output).toContain(`SKIP ${GROUP} ${STEPS[10]}`);
    expectEveryConnectionStopped();
  });

  it('(b) fails naming the cap when the reading never reaches the owner, and stops both connections', async () => {
    const result = await runAgainstStub({ livePush: 'never' });

    const failures = isolationFailures(result);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(`FAIL ${GROUP} ${STEPS[6]}`);
    expect(failures[0]).toContain(
      `nothing within the ${ISOLATION_WAIT.capMs / 1000} s cap; the owner connection is Connected`
    );
    expect(failures[0]).toContain('The owner received 2 message(s) (temperature ×2)');
    expect(metric(result, 'isolation-peer-messages')).toEqual([]);
    expectEveryConnectionStopped();
  });

  it('(b) fails when the peer is not refused POST /cooks, before any reading is sent', async () => {
    const result = await runAgainstStub({ allowAnyDevice: true });

    const failures = isolationFailures(result);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(`FAIL ${GROUP} ${STEPS[4]}`);
    expect(failures[0]).toContain('POST /cooks (peer) → 201: expected 403');
    expect(result.output).toContain(`SKIP ${GROUP} ${STEPS[5]}`);
    expectEveryConnectionStopped();
  });
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('signalr isolation: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(isolationGroup, 'signalr isolation', [
    ['POST /cooks', 1, 1],
    ['GET /cooks', 1, 1],
    ['POST /cooks/{cookId}/stop', 1, 1],
    ['POST /devices/claim', 1, 1],
  ]);
});

describe('signalr isolation: the cooks it starts (#749)', () => {
  it('HAR-67: starts one cook as the owner and is refused one as the peer', async () => {
    const result = await runAgainstStub({}, 'ok', [isolationGroup]);

    expect(result.failures).toEqual([]);
    const posts = currentStub().requests.filter(
      r => r.method === 'POST' && r.path === '/api/cooks'
    );
    expect(posts.filter(r => r.authorization === `Bearer ${TOKEN}`)).toHaveLength(1);
    expect(posts.filter(r => r.authorization === `Bearer ${PEER_TOKEN}`)).toHaveLength(1);
  });
});
