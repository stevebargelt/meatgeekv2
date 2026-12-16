/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import { randomUUID } from 'crypto';
import { once } from 'events';
import { runAcceptance } from './lib/runner';
import {
  CHART_DEVICE,
  PEER_TOKEN,
  RU,
  SIM_DEVICE,
  TOKEN,
  chartEnv,
  deviceScriptsDir,
  dpsEnv,
  currentStub,
  installStubHarness,
  run,
  runAgainstStub,
  setInProcessChildren,
  setStub,
  simEnv,
  startStub,
  stub,
  writeFakeDeviceScripts,
} from './lib/stub-harness.testing';

installStubHarness();

describe('live acceptance runner (against an in-process stub)', () => {
  it("HAR-68: sends a proof's extra headers, but never lets them replace the caller's token", async () => {
    const result = await runAgainstStub({}, 'ok', [
      {
        name: 'headers',
        create: () => [
          {
            name: 'GET /cooks with X-Request-ID and a forged Authorization',
            run: async api => {
              const response = await api.request({
                method: 'GET',
                path: '/cooks',
                headers: { 'X-Request-ID': 'acceptance-headers', authorization: 'Bearer forged' },
              });
              api.expectStatus(response, 200);
            },
          },
        ],
      },
    ]);

    expect(result.failures).toEqual([]);
    expect(currentStub().requests).toEqual([
      {
        method: 'GET',
        path: '/api/cooks',
        authorization: `Bearer ${TOKEN}`,
        requestId: 'acceptance-headers',
      },
    ]);
  });

  it.each([
    ['ACCEPTANCE_BASE_URL', { ACCEPTANCE_BEARER_TOKEN: TOKEN }],
    ['ACCEPTANCE_BEARER_TOKEN', { ACCEPTANCE_BASE_URL: 'http://127.0.0.1:9/api' }],
    [
      'ACCEPTANCE_BEARER_TOKEN',
      { ACCEPTANCE_BASE_URL: 'http://127.0.0.1:9/api', ACCEPTANCE_BEARER_TOKEN: '  ' },
    ],
  ])('(d) exits non-zero naming %s when it is missing', async (name, env) => {
    const result = await run(env);

    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain(`${name} is not set`);
    expect(result.failures.join('\n')).toContain(name);
  });

  it('(d) names both variables when neither is set', async () => {
    const result = await run({});

    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain('ACCEPTANCE_BASE_URL is not set');
    expect(result.output).toContain('ACCEPTANCE_BEARER_TOKEN is not set');
  });

  it.each([undefined, '  '])(
    '(d) HAR-67: refuses to run when ACCEPTANCE_PEER_BEARER_TOKEN is %p',
    async value => {
      setStub(await startStub());
      const result = await run({
        ACCEPTANCE_BASE_URL: currentStub().baseUrl,
        ACCEPTANCE_BEARER_TOKEN: TOKEN,
        ACCEPTANCE_PEER_BEARER_TOKEN: value,
        ...simEnv(),
      });

      expect(result.exitCode).toBe(2);
      expect(result.failures).toEqual([
        'acceptance: ACCEPTANCE_PEER_BEARER_TOKEN is not set; the live acceptance run needs it',
      ]);
      // Nothing ran: no request, no SignalR connection.
      expect(currentStub().requests).toHaveLength(0);
      expect(currentStub().signalRRequests).toHaveLength(0);
    }
  );

  it('(e) never prints the token, even when the server echoes it back', async () => {
    const outputs: string[] = [];

    outputs.push((await runAgainstStub({ echoAuthorization: true })).output);
    await currentStub().close();
    outputs.push(
      (
        await runAgainstStub({
          echoAuthorization: true,
          failRoute: { route: 'POST /cooks', status: 500 },
        })
      ).output
    );
    await currentStub().close();
    outputs.push(
      (await runAgainstStub({ echoAuthorization: true, omitChargeOn: 'GET /cooks' })).output
    );

    // The echoing stub did reach the failure path, with the token in its body...
    expect(outputs[1]).toContain('POST /cooks → 500');
    for (const output of outputs) {
      expect(output).not.toContain(TOKEN);
      expect(output).not.toContain('SECRET-acceptance-token');
      // HAR-67: nor the peer's.
      expect(output).not.toContain(PEER_TOKEN);
      expect(output).not.toContain('SECRET-peer-token');
      expect(output).not.toMatch(/authorization/i);
    }
    // ...and the token was in fact sent on authenticated requests.
    expect(currentStub().requests.some(r => r.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  it('HAR-140: in DPS mode every device is claimed with its own code, the standing ones once per run', async () => {
    // Real children throughout: the fake scripts check what the runner hands
    // a real process (its arguments, its environment, an executable path).
    setInProcessChildren(false);
    const result = await runAgainstStub({}, 'ok', undefined);

    expect(result.failures).toEqual([]);
    const claims = result.lines
      .filter(line => /^\s+POST\s+\/devices\/claim\s+\d{3}\s+\d+ ms/.test(line))
      .map(line => /\s(\d{3})\s/.exec(line)?.[1]);
    // In file order: the three fresh devices are new (201: cooks lifecycle,
    // devices, temperatures); the owner already held the simulated device
    // (200, device silent), and its later groups claim it again with the same
    // code (200: device twin, device unit, history cookId, milestone reached, notification
    // rules, isolation, live temperature, smoker ready, round trip); the
    // chart device was held too (200). HAR-142: between them, the owner's claims in the
    // claim group (three refusals, the claim, its retry), the release group
    // (both devices, then the old code after the release) and the revoke
    // group; the peer's claims are lines of their own.
    expect(claims).toEqual([
      '201',
      ...['403', '403', '403', '201', '200'],
      ...['201', '201', '403'],
      '201',
      ...[
        '200',
        '200',
        '200',
        '201',
        '200',
        '200',
        '200',
        '200',
        '200',
        '200',
        '200',
        '201',
        '200',
      ],
    ]);
    // HAR-145: one POST /devices, the devices group's proof that the removed
    // route is not served; it registers nothing.
    expect(
      currentStub().requests.filter(r => r.method === 'POST' && r.path === '/api/devices')
    ).toHaveLength(1);
    // The simulated device's code is read once: its first claim; later
    // groups reuse it without another twin sync or read.
    const readsOf = (label: string) =>
      result.lines.filter(line => new RegExp(`^\\s+EXEC\\s+${label} claim-code\\s`).test(line));
    expect(readsOf('simdevice')).toHaveLength(1);
    expect(readsOf('simdevice \\(chart\\)')).toHaveLength(1);
    expect(currentStub().mintedCodes.length).toBeGreaterThanOrEqual(5);
    for (const code of currentStub().mintedCodes) expect(result.output).not.toContain(code);
    expect(result.output).not.toContain('"claimCode"');
    // Neither standing device is released.
    expect(currentStub().deviceIds()).toEqual([SIM_DEVICE, CHART_DEVICE].sort());
  });

  it('starts each run with a fresh synthetic device, so reruns never collide', async () => {
    setStub(await startStub());
    const env = {
      ACCEPTANCE_BASE_URL: currentStub().baseUrl,
      ACCEPTANCE_BEARER_TOKEN: TOKEN,
      ACCEPTANCE_PEER_BEARER_TOKEN: PEER_TOKEN,
      ...simEnv(),
      ...chartEnv(),
      ...dpsEnv,
    };
    const scripts = writeFakeDeviceScripts();
    const first = await runAcceptance({
      env,
      write: () => undefined,
      runId: `r-${randomUUID()}`,
      deviceScriptsDir: scripts,
    });
    const lines: string[] = [];
    const second = await runAcceptance({
      env,
      write: line => lines.push(line),
      runId: `r-${randomUUID()}`,
      deviceScriptsDir: scripts,
    });

    expect([first.exitCode, second.exitCode]).toEqual([0, 0]);
    // HAR-44: the standing simulated device is reused, never registered again.
    // HAR-140: the second run reuses its state dir, so its code shows
    // claimed and the GET proves it is the caller's. HAR-145: the one POST /devices is the devices
    // group's proof that the removed route is not served (404).
    expect(lines.some(line => /^\s+GET\s+\/devices\/\{id\}\s+200\s/.test(line))).toBe(true);
    const requestLines = lines.slice(0, lines.indexOf('RU per route'));
    expect(requestLines.filter(line => /^\s+POST\s+\/devices\s/.test(line))).toEqual([
      expect.stringMatching(/^\s+POST\s+\/devices\s+404\s/),
    ]);
    expect(lines).toContain(
      'PASS telemetry round-trip › POST /devices/claim claims the simulated device for the caller'
    );
  });
});
