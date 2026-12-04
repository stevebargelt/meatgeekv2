/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */

import {
  PEER_SIGNALR_CLIENT_TOKEN,
  SIGNALR_CLIENT_TOKEN,
  SIGNALR_ROUTES,
  currentStub,
  installStubHarness,
  runAgainstStub,
  stub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('live acceptance runner (against an in-process stub)', () => {
  it('(a) HAR-57: connects a SignalR client with the negotiated url and token, then stops it', async () => {
    const result = await runAgainstStub();

    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('PASS signalr negotiate › POST /negotiate returns a url');
    expect(result.output).toContain('PASS signalr negotiate › a SignalR client connects');
    const calls = currentStub().signalRRequests.map(r => `${r.method} ${r.path.split('?')[0]}`);
    expect(calls[0]).toBe('POST /client/negotiate');
    expect(calls).toContain('GET /client/');
    expect(calls).toContain('POST /client/');
    // stop() ends the connection with a DELETE, after the handshake POST. (A
    // close message the client POSTs can race the DELETE, so it need not be last.)
    expect(calls.lastIndexOf('DELETE /client/')).toBeGreaterThan(calls.indexOf('POST /client/'));
    // Every SignalR call presented a negotiated token (HAR-67: the owner's or
    // the peer's), never an API bearer.
    expect(
      currentStub().signalRRequests.every(
        r =>
          r.authorization === `Bearer ${SIGNALR_CLIENT_TOKEN}` ||
          r.authorization === `Bearer ${PEER_SIGNALR_CLIENT_TOKEN}`
      )
    ).toBe(true);
    // Neither the token nor the client url reaches the output.
    expect(result.output).not.toContain(SIGNALR_CLIENT_TOKEN);
    expect(result.output).not.toContain('/client/');
  });

  it.each(SIGNALR_ROUTES)(
    '(b) exits non-zero and names %s when it returns a wrong status',
    async route => {
      const result = await runAgainstStub({ failRoute: { route, status: 503 } });

      expect(result.exitCode).not.toBe(0);
      // HAR-63, HAR-67: the live-temperature and isolation groups negotiate
      // too; HAR-142: so does the device release group.
      expect(result.failures).toHaveLength(4);
      for (const group of [
        'device release ›',
        'signalr isolation ›',
        'signalr live temperature ›',
        'signalr negotiate ›',
      ]) {
        expect(result.failures.find(line => line.includes(group))).toContain(`${route} → 503`);
      }
      expect(result.output).toContain('SKIP signalr negotiate › a SignalR client connects');
      expect(result.output).toContain(
        'SKIP signalr live temperature › simdevice --count 1 sends one reading'
      );
      expect(currentStub().signalRRequests).toEqual([]);
    }
  );

  it("(b) HAR-59: a 503 from POST /negotiate prints the body's reason, naming the failed SignalR call", async () => {
    const result = await runAgainstStub({
      negotiateUnavailableReason: 'signalr_generate_token_status_429',
    });

    expect(result.exitCode).not.toBe(0);
    // HAR-63, HAR-67: the live-temperature and isolation groups negotiate too,
    // and report it the same way; HAR-142: so does the device release group.
    expect(result.failures).toHaveLength(4);
    expect(result.failures[0]).toContain('FAIL device release › POST /negotiate returns 200');
    expect(result.failures[1]).toContain('FAIL signalr isolation › the owner negotiates');
    expect(result.failures[2]).toContain(
      'FAIL signalr live temperature › POST /negotiate returns 200'
    );
    expect(result.failures[3]).toContain(
      'FAIL signalr negotiate › POST /negotiate returns a url and an accessToken'
    );
    for (const failure of result.failures) {
      expect(failure).toContain('POST /negotiate → 503');
      expect(failure).toContain(
        'expected 200, got 503 (SIGNALR_UNAVAILABLE); reason signalr_generate_token_status_429'
      );
    }
  });

  it('(b) HAR-81: a request charge on POST /negotiate fails the negotiate proof', async () => {
    // negotiate must read no devices; a charge means a Cosmos read came back.
    const result = await runAgainstStub({ negotiateCharge: '2.66' });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(
      'FAIL signalr negotiate › POST /negotiate returns a url and an accessToken'
    );
    expect(result.failures[0]).toContain('negotiate reported a request charge');
  });

  it('(b) HAR-59: a reason that is not a fixed signalr_ code is not printed', async () => {
    const result = await runAgainstStub({
      negotiateUnavailableReason:
        'PUT https://acct.service.signalr.net/api/hubs failed for tid:oid',
    });

    expect(result.exitCode).not.toBe(0);
    // HAR-77: the spec's reason pattern refuses it before the proof looks; the
    // contract line names the field, never its value.
    expect(result.failures[0]).toContain(
      'POST /negotiate → 503: contract: POST /negotiate (negotiate) 503: the body does not match the schema: /reason must match pattern'
    );
    expect(result.output).not.toContain('acct.service.signalr.net');
    expect(result.output).not.toContain('tid:oid');
  });

  it('(b) HAR-57: fails the connect proof when SignalR refuses the token, printing neither token nor url', async () => {
    const result = await runAgainstStub({ signalRRejectsToken: true });

    expect(result.exitCode).not.toBe(0);
    // HAR-63, HAR-67: the live-temperature and isolation groups connect too;
    // HAR-142: so does the device release group.
    expect(result.failures).toHaveLength(4);
    expect(result.failures[0]).toContain('FAIL device release › POST /negotiate returns 200');
    expect(result.failures[1]).toContain('FAIL signalr isolation › the owner negotiates');
    expect(result.failures[2]).toContain(
      'FAIL signalr live temperature › POST /negotiate returns 200'
    );
    expect(result.failures[3]).toContain('FAIL signalr negotiate › a SignalR client connects');
    for (const failure of result.failures) {
      expect(failure).toContain('start() failed');
    }
    expect(result.output).not.toContain(SIGNALR_CLIENT_TOKEN);
    expect(result.output).not.toContain('/client/');
  });
});
