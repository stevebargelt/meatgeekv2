import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { LIVE_WINDOW_INTERVALS } from '@meatgeekv2/api-specs';

import {
  DEFAULT_WEB_BASE_URL,
  LAST_HEARD_SKEW_MS,
  LAST_READING_TEXT,
  heardSince,
  isRetryWarning,
  lastReadingAgeMs,
  LiveEnvError,
  REQUIRED_VARIABLES,
  acceptedBuilds,
  checkDeployedSha,
  distinctiveSmokerF,
  displayTemperature,
  smokerText,
  storedChartHoldsSmoker,
  waitForStoredDip,
  syncTwinUntilDone,
  waitForDeviceRowState,
  waitForPanelLeftLive,
  PROOF_READING_INTERVAL_S,
  PROOF_LIVE_WINDOW_MS,
  isAncestorCommit,
  livePanelConnection,
  livePanelGaveUp,
  msLeftInTotpWindow,
  normalizeTotpSecret,
  parseVersionJson,
  readLiveEnv,
  redact,
  totpCode,
  newestWebCommit,
  waitForBuild,
  WEB_BUILD_PATHS,
  type Git,
  type GitOutput,
} from './helpers';

const EXPECTED = '1111111111111111111111111111111111111111';
const NEWER = '2222222222222222222222222222222222222222';
const UNRELATED = '3333333333333333333333333333333333333333';
/** An earlier commit than EXPECTED that changed the web build. */
const OLDER_WEB = '4444444444444444444444444444444444444444';

/** RFC 6238 appendix B: the SHA-1 seed is the ASCII "12345678901234567890". */
const RFC6238_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

// HAR-138: the web device is its own X.509 identity in a state dir
// `simdevice identity init` made; HAR-146: DPS mode is the only mode.
const ID_SCOPE = '0ne00SCOPE-VALUE';
const STATE_DIR = '/state/WEB-STATE-DIR-VALUE';

const FULL_ENV: Record<string, string> = {
  EXPECTED_WEB_SHA: EXPECTED,
  ACCEPTANCE_USER_UPN: 'acceptance@example.test',
  ACCEPTANCE_USER_PASSWORD: 'not-a-real-password',
  ACCEPTANCE_USER_TOTP_SECRET: 'jbsw y3dp ehpk 3pxp',
  ACCEPTANCE_WEB_DEVICE_ID: 'meatgeek-dev-simulated-smoker-web',
  ACCEPTANCE_WEB_STATE_DIR: STATE_DIR,
  ACCEPTANCE_DPS_ID_SCOPE: ID_SCOPE,
  ACCEPTANCE_SIMDEVICE_BIN: '/opt/simdevice',
};

const without = (...names: string[]) =>
  Object.fromEntries(Object.entries(FULL_ENV).filter(([name]) => !names.includes(name)));

function envError(env: Record<string, string | undefined>): LiveEnvError {
  try {
    readLiveEnv(env);
  } catch (error) {
    if (error instanceof LiveEnvError) return error;
    throw error;
  }
  throw new Error('readLiveEnv accepted the env');
}

describe('readLiveEnv', () => {
  it('reads every input, with the default web origin', () => {
    const env = readLiveEnv(FULL_ENV, new Date('2026-11-20T10:11:12.345Z'));
    expect(env).toEqual({
      webBaseUrl: DEFAULT_WEB_BASE_URL,
      expectedSha: EXPECTED,
      upn: 'acceptance@example.test',
      password: 'not-a-real-password',
      totpSecret: 'jbsw y3dp ehpk 3pxp',
      deviceId: 'meatgeek-dev-simulated-smoker-web',
      simdevice: {
        idScope: ID_SCOPE,
        endpoint: undefined,
        deviceId: 'meatgeek-dev-simulated-smoker-web',
        stateDir: STATE_DIR,
      },
      simdeviceBin: '/opt/simdevice',
      runId: '20261120T101112Z',
      webHeaders: {},
      browserWebHeaders: {},
      stagedBuild: false,
    });
  });

  // #917: the staging host serves exactly this commit's staged build.
  it('proves the staged build only when WEB_STAGED_BUILD is true', () => {
    expect(readLiveEnv({ ...FULL_ENV, WEB_STAGED_BUILD: 'true' }).stagedBuild).toBe(true);
    expect(readLiveEnv({ ...FULL_ENV, WEB_STAGED_BUILD: 'false' }).stagedBuild).toBe(false);
  });

  // #917: the staging host sits behind Vercel's Deployment Protection.
  it('sends the Vercel bypass header to the web app when VERCEL_AUTOMATION_BYPASS_SECRET is set', () => {
    expect(
      readLiveEnv({ ...FULL_ENV, VERCEL_AUTOMATION_BYPASS_SECRET: ' bypass-value ' }).webHeaders
    ).toEqual({ 'x-vercel-protection-bypass': 'bypass-value' });
    expect(readLiveEnv({ ...FULL_ENV, VERCEL_AUTOMATION_BYPASS_SECRET: ' ' }).webHeaders).toEqual(
      {}
    );
  });

  // #1054: the return from Microsoft is a followed redirect, which page.route
  // never sees, so the browser asks for the bypass cookie on its first routed
  // request. Node's fetch keeps only the header: it has no cookie jar, and
  // Vercel's 307 that sets the cookie would loop it.
  it('has the browser also ask Vercel for a cross-site bypass cookie, and fetch never', () => {
    const env = readLiveEnv({ ...FULL_ENV, VERCEL_AUTOMATION_BYPASS_SECRET: 'bypass-value' });
    expect(env.browserWebHeaders).toEqual({
      'x-vercel-protection-bypass': 'bypass-value',
      'x-vercel-set-bypass-cookie': 'samesitenone',
    });
    expect(env.webHeaders).not.toHaveProperty('x-vercel-set-bypass-cookie');
    expect(readLiveEnv(FULL_ENV).browserWebHeaders).toEqual({});
  });

  it('takes WEB_BASE_URL without its trailing slash, and the GitHub run id', () => {
    const env = readLiveEnv({
      ...FULL_ENV,
      WEB_BASE_URL: 'https://preview.example.test/',
      GITHUB_RUN_ID: '987654',
    });
    expect(env.webBaseUrl).toBe('https://preview.example.test');
    expect(env.runId).toBe('987654');
  });

  it.each(REQUIRED_VARIABLES)('names %s when it is missing', name => {
    const error = envError(without(name));
    expect(error.message).toContain(`Set ${name}.`);
    for (const other of REQUIRED_VARIABLES.filter(n => n !== name)) {
      expect(error.message).not.toContain(other);
    }
  });

  it('names every missing variable at once, and treats blank as missing', () => {
    const error = envError({ ...without('ACCEPTANCE_USER_UPN'), ACCEPTANCE_USER_PASSWORD: '  ' });
    expect(error.message).toContain('Set ACCEPTANCE_USER_UPN, ACCEPTANCE_USER_PASSWORD.');
  });

  it('names all eight when nothing is set', () => {
    expect(envError({}).message).toContain(`Set ${REQUIRED_VARIABLES.join(', ')}.`);
  });

  it('rejects a short sha, a non-https origin and a non-base32 secret, without echoing secrets', () => {
    const error = envError({
      ...FULL_ENV,
      EXPECTED_WEB_SHA: 'abc123',
      WEB_BASE_URL: 'http://meatgeekv2-web.vercel.app',
      ACCEPTANCE_USER_TOTP_SECRET: 'not base32 0189!',
    });
    expect(error.message).toContain('EXPECTED_WEB_SHA must be a full 40-character commit sha');
    expect(error.message).toContain('WEB_BASE_URL must be an https origin');
    expect(error.message).toContain('ACCEPTANCE_USER_TOTP_SECRET is not a base32 secret');
    expect(error.message).not.toContain('not base32 0189!');
  });

  it('never puts a secret in its message', () => {
    for (const name of REQUIRED_VARIABLES) {
      const message = envError(without(name)).message;
      expect(message).not.toContain(FULL_ENV['ACCEPTANCE_USER_PASSWORD']);
      expect(message).not.toContain(FULL_ENV['ACCEPTANCE_USER_TOTP_SECRET']);
      expect(message).not.toContain(STATE_DIR);
      expect(message).not.toContain(ID_SCOPE);
    }
  });
});

describe('readLiveEnv: the DPS identity (HAR-138)', () => {
  it('takes ACCEPTANCE_DPS_ENDPOINT when it is set', () => {
    const env = readLiveEnv({ ...FULL_ENV, ACCEPTANCE_DPS_ENDPOINT: ' dps.example.test ' });
    expect(env.simdevice).toMatchObject({ endpoint: 'dps.example.test' });
  });
});

// ---------------------------------------------------------------------------
// Claim Code redaction in the proof's secret redaction (HAR-138)

const CLAIM_CODE = '7K3M-9QXR-2HTV';

describe('totpCode', () => {
  it.each([
    [59, '94287082'],
    [1111111109, '07081804'],
    [1234567890, '89005924'],
    [20000000000, '65353130'],
  ])('matches the RFC 6238 SHA-1 test vector at T=%i', (seconds, code) => {
    expect(totpCode(RFC6238_SECRET, seconds * 1000, 8)).toBe(code);
  });

  it('gives the 6-digit code an authenticator app shows', () => {
    expect(totpCode(RFC6238_SECRET, 59_000)).toBe('287082');
  });

  it('accepts the secret grouped, lower case and padded', () => {
    expect(normalizeTotpSecret('gezd gnbv-gy3t qojq gezd gnbv gy3t qojq====')).toBe(RFC6238_SECRET);
    expect(totpCode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq', 59_000)).toBe('287082');
  });

  // An Entra authenticator-app secret is 16 base32 characters, 10 bytes:
  // under otplib's default 16-byte minimum. The codes were computed with
  // node:crypto's HMAC-SHA1, independently of otplib.
  it.each([
    [59, '996554'],
    [1111111109, '071271'],
  ])('accepts a 10-byte secret, as Entra issues (T=%i)', (seconds, code) => {
    expect(totpCode('jbsw y3dp ehpk 3pxp', seconds * 1000)).toBe(code);
  });

  it('counts down the 30 s window', () => {
    expect(msLeftInTotpWindow(60_000)).toBe(30_000);
    expect(msLeftInTotpWindow(89_999)).toBe(1);
  });
});

describe('checkDeployedSha', () => {
  const ancestry = (ancestor: string, descendant: string) =>
    ancestor === EXPECTED && descendant === NEWER;

  it('is ready on the exact sha', () => {
    expect(checkDeployedSha(EXPECTED, EXPECTED, () => false)).toEqual({
      ready: true,
      how: 'exact',
    });
    expect(checkDeployedSha(EXPECTED.toUpperCase(), EXPECTED, () => false)).toEqual({
      ready: true,
      how: 'exact',
    });
  });

  it('is ready on a descendant sha', () => {
    expect(checkDeployedSha(NEWER, EXPECTED, ancestry)).toEqual({ ready: true, how: 'descendant' });
  });

  it('waits on an unrelated sha, naming both', () => {
    const verdict = checkDeployedSha(UNRELATED, EXPECTED, ancestry);
    expect(verdict).toEqual({
      ready: false,
      reason: `production serves ${UNRELATED}, which does not contain ${EXPECTED}`,
    });
  });

  it('waits on local without asking git', () => {
    const isAncestor = jest.fn(() => true);
    expect(checkDeployedSha('local', EXPECTED, isAncestor)).toMatchObject({ ready: false });
    expect(isAncestor).not.toHaveBeenCalled();
  });

  it('waits on no sha or a malformed one without asking git', () => {
    const isAncestor = jest.fn(() => true);
    expect(checkDeployedSha(undefined, EXPECTED, isAncestor)).toMatchObject({ ready: false });
    expect(checkDeployedSha('--upload-pack=x', EXPECTED, isAncestor)).toMatchObject({
      ready: false,
    });
    expect(isAncestor).not.toHaveBeenCalled();
  });
});

describe('parseVersionJson', () => {
  it('reads the sha', () => {
    expect(parseVersionJson(`{"sha":"${EXPECTED}"}\n`)).toBe(EXPECTED);
  });

  it('is undefined for HTML, no sha or a non-string sha', () => {
    expect(parseVersionJson('<!doctype html><html></html>')).toBeUndefined();
    expect(parseVersionJson('{}')).toBeUndefined();
    expect(parseVersionJson('{"sha":42}')).toBeUndefined();
    expect(parseVersionJson('null')).toBeUndefined();
  });
});

describe('isAncestorCommit', () => {
  const fakeGit = (statuses: (number | null)[]) => {
    const calls: string[][] = [];
    const git: Git = args => {
      calls.push([...args]);
      return args[0] === 'fetch' ? 0 : (statuses.shift() ?? 0);
    };
    return { git, calls };
  };

  it('is true on exit 0 and false on exit 1, without fetching', () => {
    const yes = fakeGit([0]);
    expect(isAncestorCommit(EXPECTED, NEWER, yes.git)).toBe(true);
    expect(yes.calls).toEqual([['merge-base', '--is-ancestor', EXPECTED, NEWER]]);
    const no = fakeGit([1]);
    expect(isAncestorCommit(EXPECTED, UNRELATED, no.git)).toBe(false);
    expect(no.calls).toHaveLength(1);
  });

  it('fetches both commits when one is unknown, then asks again', () => {
    const { git, calls } = fakeGit([128, 0]);
    expect(isAncestorCommit(EXPECTED, NEWER, git)).toBe(true);
    expect(calls).toEqual([
      ['merge-base', '--is-ancestor', EXPECTED, NEWER],
      ['fetch', '--quiet', '--no-tags', 'origin', EXPECTED, NEWER],
      ['merge-base', '--is-ancestor', EXPECTED, NEWER],
    ]);
  });

  it('throws, naming both, when git still cannot tell', () => {
    const { git } = fakeGit([128, 128]);
    expect(() => isAncestorCommit(EXPECTED, NEWER, git)).toThrow(
      `git could not compare ${EXPECTED} and ${NEWER} (exit 128), even after fetching both from origin`
    );
  });

  it('refuses anything but a full sha', () => {
    const { git, calls } = fakeGit([0]);
    expect(() => isAncestorCommit('--all', NEWER, git)).toThrow('is not a full commit sha');
    expect(calls).toEqual([]);
  });

  it('answers for real commits in this repository', () => {
    // The ancestry of the commit checked out here. Skipped quietly where
    // there is no git history (a source tarball).
    const { spawnSync } =
      jest.requireActual<typeof import('node:child_process')>('node:child_process');
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    const parent = spawnSync('git', ['rev-parse', 'HEAD~1'], { encoding: 'utf8' }).stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(head) || !/^[0-9a-f]{40}$/.test(parent)) return;
    // HAR-121: real git, but not runGit: its 120 s kill is a live bound, and a
    // killed git would turn this answer into a fetch. Here git runs to its end.
    const git: Git = args => spawnSync('git', args, { stdio: 'ignore' }).status;
    expect(isAncestorCommit(parent, head, git)).toBe(true);
    expect(isAncestorCommit(head, parent, git)).toBe(false);
    expect(isAncestorCommit(head, head, git)).toBe(true);
  });
});

describe('WEB_BUILD_PATHS', () => {
  const root = resolve(__dirname, '../../..');

  it('is the list web-deploy-prod.yml deploys on (tools/vercel/web-inputs.txt)', () => {
    // Production deploys only a commit that changes one of these; the proof
    // must look at the same paths.
    const inputs = readFileSync(resolve(root, 'tools/vercel/web-inputs.txt'), 'utf8')
      .split('\n')
      .filter(line => line !== '');
    expect([...WEB_BUILD_PATHS]).toEqual(inputs);
  });

  it('includes every libs/ project the web source imports', () => {
    const imported = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = resolve(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.tsx?$/.test(entry.name)) {
          // Any quote, so `from '…'`, `import('…')` and `import '…'` all count.
          for (const match of readFileSync(path, 'utf8').matchAll(
            /['"`]@meatgeekv2\/([^/'"`]+)/g
          )) {
            imported.add(`libs/${match[1]}`);
          }
        }
      }
    };
    walk(resolve(root, 'apps/web/src'));
    expect(imported).toContain('libs/api-specs');
    for (const lib of imported) {
      expect(existsSync(resolve(root, lib))).toBe(true);
      expect(WEB_BUILD_PATHS).toContain(lib);
    }
  });
});

describe('newestWebCommit', () => {
  const fakeGit = (answers: { status: number | null; stdout: string }[]) => {
    const calls: string[][] = [];
    const git: GitOutput = args => {
      calls.push([...args]);
      return args[0] === 'fetch' ? { status: 0, stdout: '' } : (answers.shift() as never);
    };
    return { git, calls };
  };
  const revList = (sha: string) => ['rev-list', '-1', sha, '--', ...WEB_BUILD_PATHS];

  it('asks git for the newest commit at or before the sha that touches the web build', () => {
    const { git, calls } = fakeGit([{ status: 0, stdout: `${OLDER_WEB}\n` }]);
    expect(newestWebCommit(EXPECTED, git)).toBe(OLDER_WEB);
    expect(calls).toEqual([revList(EXPECTED)]);
  });

  it('fetches the commit when this clone does not have it, then asks again', () => {
    const { git, calls } = fakeGit([
      { status: 128, stdout: '' },
      { status: 0, stdout: `${EXPECTED}\n` },
    ]);
    expect(newestWebCommit(EXPECTED, git)).toBe(EXPECTED);
    expect(calls).toEqual([
      revList(EXPECTED),
      ['fetch', '--quiet', '--no-tags', 'origin', EXPECTED],
      revList(EXPECTED),
    ]);
  });

  it('throws when git still cannot answer, or finds no web commit', () => {
    const failing = fakeGit([
      { status: 128, stdout: '' },
      { status: 128, stdout: '' },
    ]);
    expect(() => newestWebCommit(EXPECTED, failing.git)).toThrow(
      `git could not list the commits before ${EXPECTED} (exit 128), even after fetching it from origin`
    );
    const none = fakeGit([{ status: 0, stdout: '' }]);
    expect(() => newestWebCommit(EXPECTED, none.git)).toThrow(
      `no commit at or before ${EXPECTED} changes ${WEB_BUILD_PATHS.join(', ')}`
    );
  });

  it('refuses anything but a full sha', () => {
    const { git, calls } = fakeGit([]);
    expect(() => newestWebCommit('--all', git)).toThrow('is not a full commit sha');
    expect(calls).toEqual([]);
  });

  it('answers for this repository: a commit at or before HEAD', () => {
    const { spawnSync } =
      jest.requireActual<typeof import('node:child_process')>('node:child_process');
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    // Not in a git checkout is a failure, never a silent pass.
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    const git: GitOutput = args => {
      const run = spawnSync('git', args, { encoding: 'utf8' });
      return { status: run.status, stdout: run.stdout };
    };
    const web = newestWebCommit(head, git);
    expect(spawnSync('git', ['merge-base', '--is-ancestor', web, head]).status).toBe(0);
  });
});

describe('waitForBuild', () => {
  function clock() {
    let t = 0;
    return {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
    };
  }

  it('returns at once when production already serves the sha', async () => {
    const result = await waitForBuild({
      versionUrl: 'https://web/version.json',
      expectedSha: EXPECTED,
      webCommitAtOrBefore: sha => sha,
      fetchVersion: async () => JSON.stringify({ sha: EXPECTED }),
      isAncestor: () => false,
      ...clock(),
    });
    expect(result).toEqual({ servedSha: EXPECTED, webSha: EXPECTED, how: 'exact', waitedMs: 0 });
  });

  it('polls every 15 s until a descendant is served, through read failures', async () => {
    const bodies = [
      () => JSON.stringify({ sha: UNRELATED }),
      () => {
        throw new Error('503');
      },
      () => JSON.stringify({ sha: NEWER }),
    ];
    const result = await waitForBuild({
      versionUrl: 'https://web/version.json',
      expectedSha: EXPECTED,
      webCommitAtOrBefore: sha => sha,
      fetchVersion: async () => (bodies.shift() as () => string)(),
      isAncestor: (a, d) => a === EXPECTED && d === NEWER,
      ...clock(),
    });
    expect(result).toEqual({
      servedSha: NEWER,
      webSha: EXPECTED,
      how: 'descendant',
      waitedMs: 30_000,
    });
  });

  it('waits for the expected commit itself when it changed the web build', async () => {
    const webCommitAtOrBefore = jest.fn((sha: string) => sha);
    const bodies = [JSON.stringify({ sha: OLDER_WEB }), JSON.stringify({ sha: EXPECTED })];
    const result = await waitForBuild({
      versionUrl: 'https://web/version.json',
      expectedSha: EXPECTED,
      webCommitAtOrBefore,
      fetchVersion: async () => bodies.shift() as string,
      isAncestor: () => false,
      ...clock(),
    });
    expect(webCommitAtOrBefore).toHaveBeenCalledWith(EXPECTED);
    expect(result).toEqual({
      servedSha: EXPECTED,
      webSha: EXPECTED,
      how: 'exact',
      waitedMs: 15_000,
    });
  });

  it('passes a commit that changes nothing web once production serves the web commit before it', async () => {
    // web-deploy-prod.yml skipped EXPECTED (it changes nothing the web build
    // reads), so production keeps serving OLDER_WEB, the newest web commit.
    const result = await waitForBuild({
      versionUrl: 'https://web/version.json',
      expectedSha: EXPECTED,
      webCommitAtOrBefore: () => OLDER_WEB,
      fetchVersion: async () => JSON.stringify({ sha: OLDER_WEB }),
      isAncestor: () => false,
      ...clock(),
    });
    expect(result).toEqual({ servedSha: OLDER_WEB, webSha: OLDER_WEB, how: 'exact', waitedMs: 0 });
  });

  it('still waits when production serves a web commit older than the one before the expected', async () => {
    const fetchVersion = jest.fn(async () => JSON.stringify({ sha: UNRELATED }));
    await expect(
      waitForBuild({
        versionUrl: 'https://web/version.json',
        expectedSha: EXPECTED,
        webCommitAtOrBefore: () => OLDER_WEB,
        fetchVersion,
        isAncestor: () => false,
        ...clock(),
      })
    ).rejects.toThrow(
      `Production did not serve ${OLDER_WEB} (the newest commit at or before ${EXPECTED} ` +
        'that changes the web build) or a commit after it: not done within the 900 s cap'
    );
  });

  it('gives up after 15 min, naming both shas', async () => {
    const fetchVersion = jest.fn(async () => JSON.stringify({ sha: UNRELATED }));
    await expect(
      waitForBuild({
        versionUrl: 'https://web/version.json',
        expectedSha: EXPECTED,
        webCommitAtOrBefore: sha => sha,
        fetchVersion,
        isAncestor: () => false,
        ...clock(),
      })
    ).rejects.toThrow(
      `Production did not serve ${EXPECTED} or a commit after it: not done within the 900 s cap; ` +
        `last saw https://web/version.json reported ${UNRELATED} (production serves ${UNRELATED}, ` +
        `which does not contain ${EXPECTED})`
    );
    // #949: a look starts at t = 0, 15 s, …, 14 min 45 s; none at the 15 min
    // deadline, and none given up early: 60 looks.
    expect(fetchVersion).toHaveBeenCalledTimes(60);
  });
});

describe('acceptedBuilds', () => {
  function clock() {
    let t = 0;
    return {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
    };
  }
  const wait = (served: string, stagedBuild: boolean) =>
    waitForBuild({
      versionUrl: 'https://staging/version.json',
      expectedSha: EXPECTED,
      fetchVersion: async () => JSON.stringify({ sha: served }),
      ...acceptedBuilds(stagedBuild),
      ...clock(),
    });

  // #917: stage-alias.sh pointed the staging host at EXPECTED's staged build.
  it('on the staging host, passes the exact commit', async () => {
    await expect(wait(EXPECTED, true)).resolves.toMatchObject({
      servedSha: EXPECTED,
      how: 'exact',
    });
  });

  it('on the staging host, refuses a later commit: the alias points at the wrong build', async () => {
    await expect(wait(NEWER, true)).rejects.toThrow(
      `The staging host did not serve ${EXPECTED}: not done within the 900 s cap`
    );
  });

  it('on production, keeps #568: a descendant counts, asked of git', () => {
    expect(acceptedBuilds(false).isAncestor).toBe(isAncestorCommit);
    expect(acceptedBuilds(false).missed).toBeUndefined();
    expect(acceptedBuilds(true).isAncestor(EXPECTED, NEWER)).toBe(false);
  });
});

describe('the pushed reading', () => {
  it('picks a smoker value from 300.0 to 399.9 with one decimal', () => {
    expect(distinctiveSmokerF(1_763_600_000_123)).toBe(312.3);
    expect(distinctiveSmokerF(0)).toBe(300);
    expect(distinctiveSmokerF(999)).toBe(399.9);
  });

  it('shows it as the web app does', () => {
    expect(smokerText(312.3, 'fahrenheit')).toBe('312.3 °F');
    expect(smokerText(300, undefined)).toBe('300 °F');
    expect(smokerText(312.3, 'celsius')).toBe('155.7 °C');
  });
});

describe('redact', () => {
  it('replaces every secret', () => {
    expect(redact('key=abcd1234 and abcd1234', ['abcd1234'])).toBe('key=[redacted] and [redacted]');
  });

  it('HAR-138: masks anything shaped like a claim code, but not a UUID or a device id', () => {
    expect(redact(`claim ${CLAIM_CODE}.`, [])).toBe('claim [redacted].');
    for (const text of [
      '6f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b',
      '6F1E2D3C-4B5A-4987-8A6B-5C4D3E2F1A0B',
      'meatgeek-dev-simulated-smoker-web',
    ]) {
      expect(redact(text, [])).toBe(text);
    }
  });
});

describe('livePanelConnection (step 5)', () => {
  it('is connected while it shows a Device state, whatever the Reading age (#297)', () => {
    expect(livePanelConnection('live', 'Live · last Reading 2 s ago')).toBe('connected');
    expect(livePanelConnection('unknown', 'Status unknown')).toBe('connected');
    // HAR-101, Deploy Dev App run 44833909340: the panel connected and
    // backfilled a reading from the previous run.
    expect(livePanelConnection('online', 'Online · last Reading 24 min 13 s ago')).toBe(
      'connected'
    );
    expect(livePanelConnection('offline', 'Offline · no Readings yet')).toBe('connected');
  });

  it('is not connected while connecting, reconnecting or signed out', () => {
    expect(livePanelConnection('connecting', 'Connecting…')).toBe(
      'not connected (data-state connecting, badge "Connecting…")'
    );
    expect(livePanelConnection('reconnecting', 'Reconnecting…')).toBe(
      'not connected (data-state reconnecting, badge "Reconnecting…")'
    );
    expect(livePanelConnection('signed-out', 'Sign in again')).toBe(
      'not connected (data-state signed-out, badge "Sign in again")'
    );
  });

  it('has given up only on "Sign in again", after which the app tries nothing more', () => {
    expect(livePanelGaveUp('signed-out', 'Sign in again')).toBe(true);
    expect(livePanelGaveUp('signed-out', ' Sign in again ')).toBe(true);
    expect(livePanelGaveUp('reconnecting', 'Reconnecting…')).toBe(false);
    expect(livePanelGaveUp('connecting', 'Connecting…')).toBe(false);
    expect(livePanelGaveUp('online', 'Online · last Reading 24 min 0 s ago')).toBe(false);
    expect(livePanelGaveUp(null, null)).toBe(false);
  });

  it('is not connected for a missing panel or badge copy it does not know', () => {
    expect(livePanelConnection(null, null)).toBe('not connected (data-state none, badge "")');
    expect(livePanelConnection('stale', 'No reading for 31 s')).toMatch(/^not connected/);
    expect(livePanelConnection('waiting', 'Waiting')).toMatch(/^not connected/);
  });
});

describe('LAST_READING_TEXT (#297, steps 7 and 11)', () => {
  it.each([
    'Live · last Reading 0 s ago',
    'Live · last Reading 12 s ago',
    'Online · last Reading 3 min 4 s ago',
    'Offline · last Reading 26 h 0 min ago',
  ])('matches %s', text => {
    expect(text).toMatch(LAST_READING_TEXT);
  });

  it.each([
    'Live',
    'Online · no Readings yet',
    'Status unknown',
    'Status unknown · last Reading 12 s ago',
    'Offline · last Reading ago',
    'Connected · last heard 12 s ago',
  ])('does not match %s', text => {
    expect(text).not.toMatch(LAST_READING_TEXT);
  });
});

describe('lastReadingAgeMs (#297, steps 7 and 11)', () => {
  it.each([
    ['Live · last Reading 0 s ago', 0],
    ['Live · last Reading 12 s ago', 12_000],
    ['Online · last Reading 3 min 4 s ago', 184_000],
    ['Offline · last Reading 1 h 39 min ago', 99 * 60_000],
    ['  Offline · last Reading 26 h 0 min ago ', 26 * 3_600_000],
  ])('reads %s as %i ms', (text, ms) => {
    expect(lastReadingAgeMs(text)).toBe(ms);
  });

  it.each(['Live', 'Offline · no Readings yet', 'Status unknown', ''])('is null for %s', text => {
    expect(lastReadingAgeMs(text)).toBeNull();
  });
});

describe('heardSince (HAR-143, steps 7 and 11)', () => {
  const since = Date.parse('2026-11-23T09:28:00Z');
  const readAt = Date.parse('2026-11-23T09:30:20Z');

  it('accepts activity after the sync began', () => {
    expect(heardSince(60_000, readAt, since)).toBe(true);
  });

  it('accepts a hub clock up to 5 min behind', () => {
    expect(heardSince(readAt - since + LAST_HEARD_SKEW_MS, readAt, since)).toBe(true);
  });

  it('refuses an earlier run’s activity: the 1 h 39 min of Deploy Dev App run 45146229868', () => {
    expect(heardSince(99 * 60_000, readAt, since)).toBe(false);
    expect(heardSince(readAt - since + LAST_HEARD_SKEW_MS + 1, readAt, since)).toBe(false);
  });
});

describe('the dropped connection (#878)', () => {
  it('shows a temperature as the chart frame says it: the unit, one decimal', () => {
    expect(displayTemperature(150, 'fahrenheit')).toBe(150);
    expect(displayTemperature(150, undefined)).toBe(150);
    expect(displayTemperature(150, 'celsius')).toBe(65.6);
    expect(displayTemperature(312.3, 'celsius')).toBe(155.7);
    expect(smokerText(150, 'celsius')).toBe('65.6 °C');
  });

  it('a stored chart holds the dip when a point reached the dip as its Smoker min', () => {
    const point = (min: number) => ({ smoker: { min, max: 312.3, avg: 280 } });
    expect(storedChartHoldsSmoker({ points: [point(312.3), point(150)] }, 150)).toBe(true);
    expect(storedChartHoldsSmoker({ points: [point(312.3), point(150.04)] }, 150)).toBe(true);
    expect(storedChartHoldsSmoker({ points: [point(312.3), point(151)] }, 150)).toBe(false);
    expect(storedChartHoldsSmoker({ points: [{}] }, 150)).toBe(false);
    expect(storedChartHoldsSmoker({ points: [] }, 150)).toBe(false);
    expect(storedChartHoldsSmoker({}, 150)).toBe(false);
  });

  describe('waitForStoredDip', () => {
    function clock() {
      let t = 0;
      return {
        now: () => t,
        sleep: async (ms: number) => {
          t += ms;
        },
      };
    }
    const dip = { points: [{ smoker: { min: 150 } }] };
    const before = { points: [{ smoker: { min: 312.3 } }] };

    it('returns at once when the chart already holds it, with the time waited', async () => {
      const c = clock();
      const reads: number[] = [];
      const result = await waitForStoredDip({
        ...c,
        readChart: async () => {
          reads.push(c.now());
          return { status: 200, chart: dip };
        },
      });
      expect(result).toEqual({ waitedMs: 0, reads: 1 });
      expect(reads).toEqual([0]);
    });

    it('reads every second until the chart holds it', async () => {
      const c = clock();
      const reads: number[] = [];
      const result = await waitForStoredDip({
        ...c,
        readChart: async () => {
          reads.push(c.now());
          return { status: 200, chart: reads.length < 4 ? before : dip };
        },
      });
      expect(reads).toEqual([0, 1000, 2000, 3000]);
      expect(result).toEqual({ waitedMs: 3000, reads: 4 });
    });

    it('fails after 60 s, naming the last answer', async () => {
      const c = clock();
      let reads = 0;
      await expect(
        waitForStoredDip({
          ...c,
          readChart: async () => {
            reads += 1;
            return { status: 200, chart: before };
          },
        })
      ).rejects.toThrow(
        'GET /cooks/{cookId}/chart did not hold the 150 °F dip: not done within the 60 s cap; ' +
          'last saw (60 reads; the last answered 200, its lowest Smoker 312.3 °F)'
      );
      // #949: a read every second up to the 60 s cap, none at it.
      expect(reads).toBe(60);
      expect(c.now()).toBe(60_000);
    });

    it('keeps reading through a failed read, and names it if it was the last', async () => {
      const c = clock();
      await expect(
        waitForStoredDip({
          ...c,
          readChart: async () => {
            throw new Error('fetch failed');
          },
        })
      ).rejects.toThrow('(60 reads; the last failed: fetch failed)');
      let reads = 0;
      const result = await waitForStoredDip({
        ...clock(),
        readChart: async () => {
          reads += 1;
          if (reads === 1) throw new Error('fetch failed');
          if (reads === 2) return { status: 503 };
          return { status: 200, chart: dip };
        },
      });
      expect(result.reads).toBe(3);
    });

    it('names a non-200 answer', async () => {
      await expect(
        waitForStoredDip({ ...clock(), readChart: async () => ({ status: 503 }) })
      ).rejects.toThrow('the last answered 503)');
    });
  });

  describe('waitForPanelLeftLive (#880)', () => {
    function clock() {
      let t = 0;
      return {
        now: () => t,
        sleep: async (ms: number) => {
          t += ms;
        },
      };
    }
    const live = { state: 'live', badge: 'Live · last Reading 3 s ago' };

    it('the proof sets a 10 s reading interval, so the Device is Live for 30 s after its last Reading', () => {
      expect(PROOF_READING_INTERVAL_S).toBe(10);
      expect(PROOF_LIVE_WINDOW_MS).toBe(30_000);
    });

    it("the 30 s window is the contract's: Live for LiveWindowIntervals reading intervals, which the web panel reads (#956)", () => {
      expect(PROOF_LIVE_WINDOW_MS).toBe(LIVE_WINDOW_INTERVALS * PROOF_READING_INTERVAL_S * 1000);
      const panel = readFileSync(resolve(__dirname, '../../web/src/live/live-panel.tsx'), 'utf8');
      expect(panel).toContain('liveWindowIntervals: LIVE_WINDOW_INTERVALS,');
      expect(panel).toContain('readingIntervalS: loaded?.configuration?.pollingInterval,');
    });

    it('reads every 500 ms until the panel says Online or Offline with the Reading age', async () => {
      const c = clock();
      const reads: number[] = [];
      const result = await waitForPanelLeftLive({
        ...c,
        readPanel: async () => {
          reads.push(c.now());
          if (reads.length < 3) return live;
          if (reads.length === 3)
            return { state: 'unknown', badge: 'Status unknown · last Reading 31 s ago' };
          return { state: 'offline', badge: 'Offline · last Reading 32 s ago' };
        },
      });
      expect(reads).toEqual([0, 500, 1000, 1500]);
      expect(result).toEqual({
        waitedMs: 1500,
        badge: 'Offline · last Reading 32 s ago',
        ageMs: 32_000,
      });
    });

    it('takes Online as well as Offline, but not a badge whose words differ from the state', async () => {
      const online = await waitForPanelLeftLive({
        ...clock(),
        readPanel: async () => ({ state: 'online', badge: 'Online · last Reading 1 min 2 s ago' }),
      });
      expect(online.ageMs).toBe(62_000);
      await expect(
        waitForPanelLeftLive({
          ...clock(),
          readPanel: async () => ({ state: 'online', badge: 'Offline · last Reading 40 s ago' }),
        })
      ).rejects.toThrow('the last data-state online, badge "Offline · last Reading 40 s ago"');
    });

    it('does not take Online with no Reading age', async () => {
      await expect(
        waitForPanelLeftLive({
          ...clock(),
          readPanel: async () => ({ state: 'online', badge: 'Online · no Readings yet' }),
        })
      ).rejects.toThrow('badge "Online · no Readings yet"');
    });

    it('fails after the Live window plus 30 s, naming what the panel said last', async () => {
      const c = clock();
      let reads = 0;
      await expect(
        waitForPanelLeftLive({
          ...c,
          readPanel: async () => {
            reads += 1;
            return live;
          },
        })
      ).rejects.toThrow(
        'the live panel did not change from Live to Online or Offline with the Reading age: ' +
          'not done within the 60 s cap; ' +
          'last saw (120 reads; the last data-state live, badge "Live · last Reading 3 s ago")'
      );
      // #949: a read every 500 ms up to the 60 s cap, none at it.
      expect(reads).toBe(120);
      expect(c.now()).toBe(60_000);
    });

    it('keeps reading through a failed read, and names it if it was the last', async () => {
      await expect(
        waitForPanelLeftLive({
          ...clock(),
          readPanel: async () => {
            throw new Error('Target page, context or browser has been closed');
          },
        })
      ).rejects.toThrow(
        '(120 reads; the last failed: Target page, context or browser has been closed)'
      );
    });
  });
});

describe('waitForDeviceRowState (#1085: step 11 reloads past a twin read that hung)', () => {
  function clock() {
    let t = 0;
    return {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
    };
  }
  const known = 'Offline · last Reading 53 s ago';
  const unknown = 'Status unknown · last Reading 53 s ago';

  it('takes the first read that states the state and the Reading age, with no reload', async () => {
    const reloads: number[] = [];
    const result = await waitForDeviceRowState({
      ...clock(),
      readRow: async () => known,
      reload: async () => {
        reloads.push(1);
      },
    });
    expect(result).toEqual({ text: known, reloads: 0 });
    expect(reloads).toEqual([]);
  });

  it('reloads the page while the row says Status unknown, at most every 10 s, until the state shows', async () => {
    const c = clock();
    const reloadedAt: number[] = [];
    let loads = 0;
    const result = await waitForDeviceRowState({
      ...c,
      // The page does not poll: a load's text holds until the next load.
      readRow: async () => (loads < 2 ? unknown : known),
      reload: async () => {
        reloadedAt.push(c.now());
        loads += 1;
      },
    });
    expect(reloadedAt).toEqual([10_000, 20_000]);
    expect(result).toEqual({ text: known, reloads: 2 });
  });

  it('waits, without reloading, while the row is not on the page yet', async () => {
    const c = clock();
    let reads = 0;
    const result = await waitForDeviceRowState({
      ...c,
      readRow: async () => {
        reads += 1;
        if (reads < 4) throw new Error('locator.textContent: Timeout 1000ms exceeded');
        return known;
      },
      reload: async () => {
        throw new Error('no reload expected');
      },
    });
    expect(result).toEqual({ text: known, reloads: 0 });
    expect(c.now()).toBe(3_000);
  });

  it('does not reload for "no Readings yet": it is not a failed twin read', async () => {
    let reloads = 0;
    await expect(
      waitForDeviceRowState({
        ...clock(),
        readRow: async () => 'Online · no Readings yet',
        reload: async () => {
          reloads += 1;
        },
      })
    ).rejects.toThrow('the last "Online · no Readings yet"');
    expect(reloads).toBe(0);
  });

  it('fails after 90 s of Status unknown, naming the reloads and what the row said last', async () => {
    const c = clock();
    await expect(
      waitForDeviceRowState({
        ...c,
        readRow: async () => unknown,
        reload: async () => undefined,
      })
    ).rejects.toThrow(
      "the device's row did not say its state and latest Reading: not done within the 90 s cap; " +
        `last saw (8 reloads; the last "${unknown}")`
    );
    expect(c.now()).toBe(90_000);
  });
});

describe('syncTwinUntilDone (#1085: step 4 runs a failed twin sync again)', () => {
  const hung = { code: 1, said: 'simdevice exited 1: subscribe to twin topics: context canceled' };

  it('runs one sync when it exits 0', async () => {
    let t = 0;
    const result = await syncTwinUntilDone({
      sync: async () => ({ code: 0, said: 'simdevice exited 0' }),
      now: () => t,
      sleep: async ms => {
        t += ms;
      },
    });
    expect(result).toEqual({ attempts: 1 });
    expect(t).toBe(0);
  });

  it('runs the sync again, 10 s after one fails, until one exits 0', async () => {
    let t = 0;
    const startedAt: number[] = [];
    const result = await syncTwinUntilDone({
      sync: async () => {
        startedAt.push(t);
        t += 60_000; // each failed sync ran for simdevice's whole 60 s
        return startedAt.length < 3 ? hung : { code: 0, said: 'simdevice exited 0' };
      },
      now: () => t,
      sleep: async ms => {
        t += ms;
      },
    });
    expect(result).toEqual({ attempts: 3 });
    expect(startedAt).toEqual([0, 70_000, 140_000]);
  });

  it('fails at the 3 min cap, naming the attempts and the last failure', async () => {
    let t = 0;
    await expect(
      syncTwinUntilDone({
        sync: async () => {
          t += 60_000;
          return hung;
        },
        now: () => t,
        sleep: async ms => {
          t += ms;
        },
      })
    ).rejects.toThrow(
      'the twin sync did not exit 0: not done within the 180 s cap; last saw ' +
        `(3 attempts; the last: ${hung.said})`
    );
  });
});

describe('isRetryWarning (#919: the run counts the requests the app sent again)', () => {
  it("matches the API client's warning, and only as a warning", () => {
    const text = 'MeatGeek API: POST /api/devices/claim got no answer; sending it once more';
    expect(isRetryWarning('warning', text)).toBe(true);
    expect(isRetryWarning('log', text)).toBe(false);
    expect(isRetryWarning('warning', 'got no answer; sending it once more')).toBe(false);
    expect(isRetryWarning('warning', `${text}.`)).toBe(false);
  });
});
