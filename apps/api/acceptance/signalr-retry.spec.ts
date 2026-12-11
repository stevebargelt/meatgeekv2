/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import { RAISE_POLL } from './proofs/device-silent.proof';
import { QUIET_POLL_MS } from './proofs/notification-rules.proof';
import { START_RETRY, startConnection } from './lib/signalr';
import {
  SIGNALR_CLIENT_TOKEN,
  fakeClock,
  currentStub,
  installStubHarness,
  runAgainstStub,
  stub,
} from './lib/stub-harness.testing';

installStubHarness();

describe('SignalR start() retries a throttled service (HAR-77, against the stub)', () => {
  const SIGNALR_GROUPS = [
    'device release ›',
    'signalr isolation ›',
    'signalr live temperature ›',
    'signalr negotiate ›',
  ];
  const negotiates = () =>
    currentStub().signalRRequests.filter(
      r => r.method === 'POST' && r.path.startsWith('/client/negotiate')
    ).length;

  it('passes every proof when the service answers the first client negotiates with 429', async () => {
    const result = await runAgainstStub({ signalRThrottle: 3 });

    expect(result.failures).toEqual([]);
    expect(result.exitCode).toBe(0);
    // Three throttled negotiates were retried; then each connection opened and was stopped.
    const calls = currentStub().signalRRequests.map(r => `${r.method} ${r.path.split('?')[0]}`);
    expect(calls.filter(call => call === 'DELETE /client/')).toHaveLength(negotiates() - 3);
    expect(result.output).not.toContain('/client/');
    // HAR-120: the first start() (HAR-142: the device release group's) slept
    // the live 1, 2 and 4 s between its throttled attempts, on the fake clock.
    expect(fakeClock.slept.slice(0, 3)).toEqual([1_000, 2_000, 4_000]);
  });

  it('fails each SignalR proof naming the 429 and the attempts when the service never stops throttling', async () => {
    const result = await runAgainstStub({ signalRThrottle: Infinity });

    expect(result.exitCode).not.toBe(0);
    for (const group of SIGNALR_GROUPS) {
      const failures = result.failures.filter(line => line.startsWith(`FAIL ${group}`));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain('start() failed: Error: Failed to complete negotiation');
      expect(failures[0]).toContain("Status code '429' (throttled on all 5 attempts)");
    }
    expect(negotiates()).toBe(SIGNALR_GROUPS.length * 5);
    // HAR-120: each of them slept the live 1, 2, 4 and 8 s between its five
    // attempts, on the fake clock; the device-silent group's 10 s polls and
    // the notification-rules group's 5 s ones (#883), which sort among them,
    // left out.
    const retries = fakeClock.slept.filter(
      ms => ms !== RAISE_POLL.intervalMs && ms !== QUIET_POLL_MS
    );
    expect(retries.slice(0, 4 * SIGNALR_GROUPS.length)).toEqual(
      SIGNALR_GROUPS.flatMap(() => START_RETRY.delaysMs)
    );
    expect(START_RETRY.delaysMs).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(result.output).not.toContain(SIGNALR_CLIENT_TOKEN);
    expect(result.output).not.toContain('/client/');
  });

  it('does not retry an error that is not a 429', async () => {
    let calls = 0;
    const connection = {
      start: () => {
        calls++;
        return Promise.reject(new Error("Unauthorized: Status code '401'"));
      },
    };

    await expect(startConnection(connection, 'start()', () => [])).rejects.toThrow(
      "start() failed: Error: Unauthorized: Status code '401'"
    );
    expect(calls).toBe(1);
  });

  it('masks the secrets in the failure', async () => {
    const connection = {
      start: () =>
        Promise.reject(new Error("tok-123 at https://x.service.signalr.net: Status code '429'")),
    };

    const failure = startConnection(connection, 'owner start()', () => ['tok-123']);
    await expect(failure).rejects.toThrow(
      "owner start() failed: Error: *** at <url> Status code '429' (throttled on all 5 attempts)"
    );
  });
});
