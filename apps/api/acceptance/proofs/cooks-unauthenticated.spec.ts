/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import { runAcceptance } from '../lib/runner';
import cooksUnauthenticatedGroup from './cooks-unauthenticated.proof';
import {
  PEER_TOKEN,
  TOKEN,
  currentStub,
  runAgainstStub,
  installStubHarness,
  run,
  setStub,
  simEnv,
  startStub,
  stub,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('live acceptance runner (against an in-process stub)', () => {
  it('(b) exits non-zero when the unauthenticated GET /cooks is not refused', async () => {
    // A stub that lets anyone in (e.g. Easy Auth switched off) must fail proof 1.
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
      groups: [
        {
          name: 'cooks auth',
          create: () => [
            {
              name: 'GET /cooks without a token is refused with 401',
              run: async api => {
                const response = await api.request({
                  method: 'GET',
                  path: '/cooks',
                  expectRequestCharge: false,
                });
                api.expectStatus(response, 401);
              },
            },
          ],
        },
      ],
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.failures[0]).toContain('GET /cooks → 200: expected 401');
  });
});

describe('cooks unauthenticated: the one request without a token (#749)', () => {
  it('sends GET /cooks with no Authorization header, once', async () => {
    const result = await runAgainstStub({}, 'ok', [cooksUnauthenticatedGroup]);

    expect(result.failures).toEqual([]);
    const anonymous = currentStub().requests.filter(r => r.authorization === undefined);
    expect(anonymous).toHaveLength(1);
    expect(anonymous[0]).toMatchObject({ method: 'GET', path: '/api/cooks' });
  });
});
