/** #749: split from the acceptance self-test; the stub, fakes and fake clock are in lib/stub-harness.testing.ts. */
import usersGroup from './users.proof';
import { randomUUID } from 'crypto';
import { runAcceptance } from '../lib/runner';
import {
  PEER_TOKEN,
  TOKEN,
  chartEnv,
  deviceScriptsDir,
  dpsEnv,
  currentStub,
  installStubHarness,
  itFailsOnItsOwnRoutes,
  run,
  setStub,
  simEnv,
  startStub,
  stub,
  writeFakeDeviceScripts,
} from '../lib/stub-harness.testing';

installStubHarness();

describe('live acceptance runner (against an in-process stub)', () => {
  it('accepts the profile PUT as a create on the first run and a replace on the next', async () => {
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
    expect(lines.some(line => /^\s+PUT\s+\/users\/me\s+200\s/.test(line))).toBe(true);
  });
});

/** #749: this group's own steps that each broken route fails, run alone. */
describe('users: its own failures on a broken route (#749)', () => {
  itFailsOnItsOwnRoutes(usersGroup, 'users', [
    ['PUT /users/me', 1, 1],
    ['GET /users/me', 1, 1],
  ]);
});
