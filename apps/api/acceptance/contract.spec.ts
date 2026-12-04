/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import { join } from 'path';
import { Contract } from './lib/contract';
import type { AcceptanceApi, ProofGroup } from './lib/proof';
import { ProofFailure } from './lib/proof';
import { runAcceptance } from './lib/runner';
import { expectHubMessage } from './lib/signalr';
import {
  PEER_TOKEN,
  RU,
  Run,
  SIM_DEVICE,
  TOKEN,
  fakeDir,
  currentStub,
  installStubHarness,
  run,
  runAgainstStub,
  setStub,
  simEnv,
  startStub,
  stub,
  summaryRow,
} from './lib/stub-harness.testing';

installStubHarness();

describe('OpenAPI contract (HAR-77, against the stub)', () => {
  const GROUP = 'contract';
  /** A one-proof group sending `request`, and checking the status when given. */
  const one = (request: Parameters<AcceptanceApi['request']>[0], status?: number): ProofGroup => ({
    name: GROUP,
    create: () => [
      {
        name: `${request.method} ${request.path}`,
        async run(api) {
          const response = await api.request(request);
          if (status !== undefined) api.expectStatus(response, status);
        },
      },
    ],
  });
  const contractLine = (result: Run) => result.lines.find(line => line.startsWith('CONTRACT '));

  it('prints the CONTRACT summary and METRIC contract-validated-responses after a passing run', async () => {
    const result = await runAgainstStub();

    expect(result.failures).toEqual([]);
    // One line per request above the RU table, whose rows look the same.
    // HAR-145: less the one request outside the contract, POST /devices.
    const requests = result.lines
      .slice(0, result.lines.indexOf('RU per route'))
      .filter(line => /^\s+(GET|POST|PATCH|PUT|DELETE)\s+\//.test(line))
      .filter(line => !/^\s+POST\s+\/devices\s/.test(line));
    const summary = contractLine(result);
    // Every response was checked, and the SignalR proofs checked what they received.
    expect(summary).toMatch(
      new RegExp(
        `^CONTRACT validated ${requests.length} responses, [1-9]\\d* hub messages, 0 mismatches$`
      )
    );
    expect(result.lines).toContain(`METRIC contract-validated-responses ${requests.length}`);
    // Both sit just above the totals, inside what the CI summary copies.
    const totals = result.lines.findIndex(line => line.startsWith('acceptance: '));
    expect(result.lines.indexOf(summary!)).toBeGreaterThan(result.lines.indexOf('RU per route'));
    expect(result.lines.indexOf(summary!)).toBeLessThan(totals);
  });

  it('passes a conforming response and counts it', async () => {
    const result = await runAgainstStub({}, 'ok', [one({ method: 'GET', path: '/devices' }, 200)]);

    expect(result.failures).toEqual([]);
    expect(result.lines).toContain(`PASS ${GROUP} › GET /devices`);
    expect(contractLine(result)).toBe(
      'CONTRACT validated 1 responses, 0 hub messages, 0 mismatches'
    );
    expect(result.lines).toContain('METRIC contract-validated-responses 1');
  });

  it('fails the proof on a status the operation does not declare, listing the declared ones', async () => {
    const result = await runAgainstStub(
      { failRoute: { route: 'GET /devices', status: 418 } },
      'ok',
      [one({ method: 'GET', path: '/devices' })]
    );

    expect(result.exitCode).toBe(1);
    expect(result.failures).toEqual([
      `FAIL ${GROUP} › GET /devices — GET /devices → 418: contract: GET /devices (getDevices) 418: ` +
        'the status is not declared (the spec declares 200, 401, 500)',
    ]);
    expect(contractLine(result)).toBe(
      'CONTRACT validated 1 responses, 0 hub messages, 1 mismatches'
    );
  });

  it('fails the proof on a body that breaks the schema, naming the field', async () => {
    const result = await runAgainstStub(
      {
        alterBody: {
          route: 'GET /devices/{id}',
          alter: body => ({ ...(body as object), isActive: 'yes', colour: 'red-1.2' }),
        },
      },
      'ok',
      [one({ method: 'GET', path: `/devices/${SIM_DEVICE}`, route: '/devices/{id}' })]
    );

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(
      `FAIL ${GROUP} › GET /devices/${SIM_DEVICE} — GET /devices/{id} → 200: ` +
        'contract: GET /devices/{id} (getDevice) 200: the body does not match the schema: '
    );
    expect(result.failures[0]).toContain("(root) must NOT have additional properties 'colour'");
    expect(result.failures[0]).toContain('/isActive must be boolean');
    // The line names the field, never its value.
    expect(result.failures[0]).not.toContain('red-1.2');
  });

  describe('HAR-145: a request outside the contract (the removed POST /devices)', () => {
    const removed = {
      method: 'POST',
      path: '/devices',
      outsideContract: true,
      body: { deviceId: 'acceptance-firstcome-1', name: 'First come', model: 'm' },
    } as const;

    it('is sent, is neither checked nor counted, needs no request charge, and its note reaches the PASS line', async () => {
      const result = await runAgainstStub({}, 'ok', [
        {
          name: GROUP,
          create: () => [
            {
              name: 'POST /devices is not served',
              async run(api) {
                const response = await api.request(removed);
                api.expectStatus(response, 404);
                return `POST /devices answered ${response.status}`;
              },
            },
          ],
        },
      ]);

      expect(result.failures).toEqual([]);
      expect(result.lines).toContain(
        `PASS ${GROUP} › POST /devices is not served — POST /devices answered 404`
      );
      expect(result.lines.some(line => /^\s+POST\s+\/devices\s+404\s/.test(line))).toBe(true);
      expect(contractLine(result)).toBe(
        'CONTRACT validated 0 responses, 0 hub messages, 0 mismatches'
      );
      expect(currentStub().deviceIds()).not.toContain('acceptance-firstcome-1');
    });

    it('a proof that resolves to nothing keeps the bare PASS line', async () => {
      const result = await runAgainstStub({}, 'ok', [
        one({ method: 'GET', path: '/devices' }, 200),
      ]);
      expect(result.lines).toContain(`PASS ${GROUP} › GET /devices`);
      expect(
        result.lines.filter(line => line.startsWith(`PASS ${GROUP} › GET /devices —`))
      ).toEqual([]);
    });

    it('is refused, before anything is sent, for a method and path the spec does describe', async () => {
      const result = await runAgainstStub({}, 'ok', [
        one({ method: 'GET', path: '/devices', outsideContract: true }),
      ]);

      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]).toContain(
        'contract: GET /devices is getDevices in openapi.yaml, so it is not outside the contract'
      );
      expect(currentStub().requests.filter(r => r.path === '/api/devices')).toEqual([]);
    });

    it('without outsideContract, POST /devices fails: the contract has no such operation', async () => {
      const result = await runAgainstStub({}, 'ok', [
        one({ method: 'POST', path: '/devices', body: removed.body }),
      ]);

      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]).toContain(
        'contract: POST /devices matches no operation in openapi.yaml'
      );
    });
  });

  it('fails the proof when the declared X-Request-ID header is missing', async () => {
    const result = await runAgainstStub({ omitRequestIdOn: 'GET /devices' }, 'ok', [
      one({ method: 'GET', path: '/devices' }, 200),
    ]);

    expect(result.failures).toEqual([
      `FAIL ${GROUP} › GET /devices — GET /devices → 200: contract: GET /devices (getDevices) 200: ` +
        'the declared X-Request-ID header is missing',
    ]);
  });

  it('checks an unauthenticated request against the 401 response too', async () => {
    const unauthenticated = one(
      { method: 'GET', path: '/cooks', authenticated: false, expectRequestCharge: false },
      401
    );

    // Easy Auth's own 401: no body, and the 401 declares no X-Request-ID.
    const platform = await runAgainstStub({}, 'ok', [unauthenticated]);
    expect(platform.failures).toEqual([]);
    expect(contractLine(platform)).toBe(
      'CONTRACT validated 1 responses, 0 hub messages, 0 mismatches'
    );
    await currentStub().close();

    // The handler's 401 body must be an UnauthenticatedError.
    const handler = await runAgainstStub(
      {
        unauthenticatedBody: {
          error: 'UNAUTHENTICATED',
          reason: 'principal_header_missing',
          requestId: 'i',
        },
      },
      'ok',
      [unauthenticated]
    );
    expect(handler.failures).toEqual([]);
    await currentStub().close();

    const wrong = await runAgainstStub(
      { unauthenticatedBody: { error: 'UNAUTHENTICATED' } },
      'ok',
      [unauthenticated]
    );
    expect(wrong.failures).toEqual([
      `FAIL ${GROUP} › GET /cooks — GET /cooks → 401: contract: GET /cooks (listCooks) 401: ` +
        "the body does not match the schema: (root) must have required property 'reason'; " +
        "(root) must have required property 'requestId'",
    ]);
  });

  it('fails at request time, before sending, on a route that is not in the spec', async () => {
    const result = await runAgainstStub({}, 'ok', [
      one({ method: 'GET', path: '/cookz' }),
      one({ method: 'DELETE', path: '/cooks/abc', route: '/cooks/{cookId}' }),
      one({ method: 'GET', path: '/devices/abc', route: '/cooks/{cookId}' }),
    ]);

    expect(result.failures).toEqual([
      `FAIL ${GROUP} › GET /cookz — GET /cookz → no response: ` +
        'contract: GET /cookz matches no operation in openapi.yaml',
      `FAIL ${GROUP} › DELETE /cooks/abc — DELETE /cooks/{cookId} → no response: ` +
        'contract: DELETE /cooks/{cookId} is not an operation in openapi.yaml',
      `FAIL ${GROUP} › GET /devices/abc — GET /cooks/{cookId} → no response: ` +
        'contract: the path /devices/abc does not fit the route /cooks/{cookId}',
    ]);
    expect(currentStub().requests).toEqual([]);
    expect(contractLine(result)).toBe(
      'CONTRACT validated 0 responses, 0 hub messages, 0 mismatches'
    );
  });

  it('derives the route from the path when a proof gives none, a literal segment winning', async () => {
    const result = await runAgainstStub({}, 'ok', [
      one({ method: 'GET', path: '/devices/abc' }, 404),
      one({ method: 'GET', path: '/temperatures/history?deviceId=abc' }, 404),
    ]);

    expect(result.failures).toEqual([]);
    expect(result.lines.some(line => /^\s+GET\s+\/devices\/\{id\}\s+404\s/.test(line))).toBe(true);
    expect(summaryRow(result.output, 'GET /devices/{id}')).toBeDefined();
    expect(summaryRow(result.output, 'GET /temperatures/history')).toBeDefined();
  });

  it('exits 2 before any request when the spec cannot be loaded', async () => {
    setStub(await startStub());
    const lines: string[] = [];
    const result = await runAcceptance({
      env: {
        ACCEPTANCE_BASE_URL: currentStub().baseUrl,
        ACCEPTANCE_BEARER_TOKEN: TOKEN,
        ACCEPTANCE_PEER_BEARER_TOKEN: PEER_TOKEN,
        ...simEnv(),
      },
      write: line => lines.push(line),
      specPath: join(fakeDir, 'missing-openapi.yaml'),
    });

    expect(result.exitCode).toBe(2);
    expect(result.failures[0]).toMatch(/^acceptance: the OpenAPI contract could not be loaded: /);
    expect(currentStub().requests).toEqual([]);
  });

  describe('expectHubMessage', () => {
    let contract: Contract;
    const started = {
      type: 'cook_started',
      timestamp: '2026-11-20T12:00:00.000Z',
      messageId: '6f1c2b8e-3d4a-4f6b-9c7d-0e1f2a3b4c5d',
      deviceId: 'meatgeek3',
      userId: 'tid:oid',
      cookId: '0b7c1d52-9e1f-4c3a-8d2e-5f6a7b8c9d0e',
      correlation: { id: 'invocation-1' },
      payload: {
        id: '0b7c1d52-9e1f-4c3a-8d2e-5f6a7b8c9d0e',
        userId: 'tid:oid',
        deviceId: 'meatgeek3',
        name: 'Brisket',
        status: 'active',
        startTime: '2026-11-20T12:00:00.000Z',
        smokerTarget: 225,
      },
    };

    beforeAll(async () => {
      contract = await Contract.load();
    });

    it('passes a message that matches its target and counts it', () => {
      expect(() => expectHubMessage({ contract }, 'cook_started', started)).not.toThrow();
      expect(contract.counts).toMatchObject({ hubMessages: 1, mismatches: 0 });
    });

    it('fails a message of the wrong shape, naming the target and the field', () => {
      const wrong = { ...started, payload: { ...started.payload, status: 'smoking' } };
      const { cookId: _cookId, ...noCookId } = started;

      expect(() => expectHubMessage({ contract }, 'cook_started', wrong)).toThrow(ProofFailure);
      expect(() => expectHubMessage({ contract }, 'cook_started', wrong)).toThrow(
        'contract: hub message cook_started: the message does not match the schema: ' +
          '/payload/status must be equal to one of the allowed values'
      );
      expect(() => expectHubMessage({ contract }, 'cook_started', noCookId)).toThrow(
        "(root) must have required property 'cookId'"
      );
      // A cook_started envelope is not a valid cook_stopped one.
      expect(() => expectHubMessage({ contract }, 'cook_stopped', started)).toThrow(
        "contract: hub message cook_stopped: the message does not match the schema: (root) must NOT have additional properties 'cookId'"
      );
    });

    it('fails a message on a target x-signalr does not list', () => {
      expect(() => expectHubMessage({ contract }, 'cook_renamed', started)).toThrow(
        'contract: hub message cook_renamed: the target is not in x-signalr.messages'
      );
    });
  });
});
