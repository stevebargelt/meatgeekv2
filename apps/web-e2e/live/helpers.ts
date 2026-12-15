import { spawnSync } from 'node:child_process';
import { createGuardrails, generateSync } from 'otplib';
import { poll } from '@meatgeekv2/live-proofs';

/**
 * The pure parts of the live browser proof (HAR-99): reading its inputs, the
 * build check, the ancestor check and the TOTP code. None of them needs a
 * browser, so jest covers them (helpers.test.ts).
 *
 * Nothing here writes to the console. Error messages name variables, never
 * their values, except the two commit shas, which are not secret.
 */

export const DEFAULT_WEB_BASE_URL = 'https://meatgeekv2-web.vercel.app';

/**
 * Every input the proof cannot run without, in the order the docs list them.
 * HAR-146: simdevice runs in DPS mode, the only mode: the device is its own
 * X.509 identity in ACCEPTANCE_WEB_STATE_DIR, with the DPS ID scope.
 * ACCEPTANCE_DPS_ENDPOINT is optional.
 */
export const REQUIRED_VARIABLES = [
  'EXPECTED_WEB_SHA',
  'ACCEPTANCE_USER_UPN',
  'ACCEPTANCE_USER_PASSWORD',
  'ACCEPTANCE_USER_TOTP_SECRET',
  'ACCEPTANCE_WEB_DEVICE_ID',
  'ACCEPTANCE_WEB_STATE_DIR',
  'ACCEPTANCE_DPS_ID_SCOPE',
  'ACCEPTANCE_SIMDEVICE_BIN',
] as const;

/** How simdevice gets the web device: its DPS identity. */
export interface SimDeviceCredential {
  readonly idScope: string;
  readonly endpoint: string | undefined;
  readonly deviceId: string;
  readonly stateDir: string;
}

/**
 * The whole environment simdevice runs with: PATH and HOME from `base`, plus
 * MEATGEEK_DPS_ID_SCOPE, MEATGEEK_DEVICE_ID, MEATGEEK_STATE_DIR and, when
 * given, MEATGEEK_DPS_ENDPOINT.
 */
export function simDeviceEnv(
  credential: SimDeviceCredential,
  base: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const env: Record<string, string> = { PATH: base['PATH'] ?? '', HOME: base['HOME'] ?? '' };
  env['MEATGEEK_DPS_ID_SCOPE'] = credential.idScope;
  env['MEATGEEK_DEVICE_ID'] = credential.deviceId;
  env['MEATGEEK_STATE_DIR'] = credential.stateDir;
  if (credential.endpoint !== undefined) env['MEATGEEK_DPS_ENDPOINT'] = credential.endpoint;
  return env;
}

export interface LiveEnv {
  /** The web app's origin, no trailing slash. */
  readonly webBaseUrl: string;
  readonly expectedSha: string;
  readonly upn: string;
  readonly password: string;
  readonly totpSecret: string;
  readonly deviceId: string;
  /** HAR-138: the web device's DPS identity. */
  readonly simdevice: SimDeviceCredential;
  readonly simdeviceBin: string;
  /** Names this run's cook: the GitHub Actions run id, or a timestamp locally. */
  readonly runId: string;
}

/** A missing or malformed input. The message names variables, never values. */
export class LiveEnvError extends Error {
  override name = 'LiveEnvError';
}

const SHA = /^[0-9a-f]{40}$/;

export const isCommitSha = (value: string): boolean => SHA.test(value);

/**
 * Read and check the proof's inputs. Throws one LiveEnvError naming every
 * variable that is unset or blank, then (once all are set) every one that is
 * malformed.
 */
export function readLiveEnv(
  env: Readonly<Record<string, string | undefined>>,
  now: Date = new Date()
): LiveEnv {
  const value = (name: string) => env[name]?.trim() ?? '';
  const missing = REQUIRED_VARIABLES.filter(name => value(name) === '');
  if (missing.length > 0) {
    throw new LiveEnvError(
      `The live browser proof is missing ${missing.length === 1 ? 'an input' : 'inputs'}. ` +
        `Set ${missing.join(', ')}. ` +
        'See "Live browser proof" in docs/development/live-acceptance.md.'
    );
  }

  const problems: string[] = [];
  const webBaseUrl = (value('WEB_BASE_URL') || DEFAULT_WEB_BASE_URL).replace(/\/+$/, '');
  if (!isWebOrigin(webBaseUrl)) {
    problems.push(`WEB_BASE_URL must be an https origin (or http://localhost), got ${webBaseUrl}`);
  }
  const expectedSha = value('EXPECTED_WEB_SHA').toLowerCase();
  if (!isCommitSha(expectedSha)) {
    problems.push(
      `EXPECTED_WEB_SHA must be a full 40-character commit sha, got ${value('EXPECTED_WEB_SHA')}`
    );
  }
  // Not the secret itself: only whether it is base32.
  if (!/^[A-Z2-7]+$/.test(normalizeTotpSecret(value('ACCEPTANCE_USER_TOTP_SECRET')))) {
    problems.push('ACCEPTANCE_USER_TOTP_SECRET is not a base32 secret');
  }
  if (problems.length > 0) {
    throw new LiveEnvError(`The live browser proof has bad inputs: ${problems.join('; ')}.`);
  }

  return {
    webBaseUrl,
    expectedSha,
    upn: value('ACCEPTANCE_USER_UPN'),
    password: env['ACCEPTANCE_USER_PASSWORD'] ?? '',
    totpSecret: value('ACCEPTANCE_USER_TOTP_SECRET'),
    deviceId: value('ACCEPTANCE_WEB_DEVICE_ID'),
    simdevice: {
      idScope: value('ACCEPTANCE_DPS_ID_SCOPE'),
      endpoint: value('ACCEPTANCE_DPS_ENDPOINT') || undefined,
      deviceId: value('ACCEPTANCE_WEB_DEVICE_ID'),
      stateDir: value('ACCEPTANCE_WEB_STATE_DIR'),
    },
    simdeviceBin: value('ACCEPTANCE_SIMDEVICE_BIN'),
    runId: value('GITHUB_RUN_ID') || now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, 'Z'),
  };
}

function isWebOrigin(url: string): boolean {
  try {
    const parsed = new URL(url);
    const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    return (
      (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && local)) &&
      parsed.pathname === '/' &&
      !parsed.search &&
      !parsed.hash
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// TOTP

/** Authenticator apps show secrets in groups, lower case, sometimes padded. */
export function normalizeTotpSecret(secret: string): string {
  return secret.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
}

export const TOTP_PERIOD_S = 30;

/**
 * otplib refuses secrets under 16 bytes by default (its `MIN_SECRET_BYTES`, a
 * rule for secrets you generate). Microsoft generates this one, and an Entra
 * authenticator-app secret is 16 base32 characters: 10 bytes. We only compute
 * codes for a secret we were handed, so accept any length.
 */
const TOTP_GUARDRAILS = createGuardrails({ MIN_SECRET_BYTES: 1 });

/** The 6-digit RFC 6238 code (SHA-1, 30 s) for `secret` at `nowMs`. */
export function totpCode(secret: string, nowMs: number, digits = 6): string {
  return generateSync({
    secret: normalizeTotpSecret(secret),
    epoch: Math.floor(nowMs / 1000),
    digits,
    guardrails: TOTP_GUARDRAILS,
  });
}

/** Milliseconds until the code for `nowMs` stops being current. */
export function msLeftInTotpWindow(nowMs: number): number {
  const periodMs = TOTP_PERIOD_S * 1000;
  return periodMs - (nowMs % periodMs);
}

// ---------------------------------------------------------------------------
// Which build production serves

/** The `sha` in a version.json body, or undefined when there is none. */
export function parseVersionJson(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as unknown;
    const sha = (parsed as { sha?: unknown } | null)?.sha;
    return typeof sha === 'string' && sha.trim() !== '' ? sha.trim() : undefined;
  } catch {
    return undefined;
  }
}

export type BuildVerdict =
  | { readonly ready: true; readonly how: 'exact' | 'descendant' }
  | { readonly ready: false; readonly reason: string };

/**
 * Is the build production serves (`deployed`, from version.json) the expected
 * commit, or one that contains it? A newer `main` commit may already be live
 * by the time this run looks, which is just as good.
 */
export function checkDeployedSha(
  deployed: string | undefined,
  expected: string,
  isAncestor: (ancestor: string, descendant: string) => boolean
): BuildVerdict {
  if (deployed === undefined) return { ready: false, reason: 'version.json has no sha' };
  const sha = deployed.toLowerCase();
  if (sha === expected.toLowerCase()) return { ready: true, how: 'exact' };
  if (sha === 'local') {
    return { ready: false, reason: 'production serves a build with no commit (sha "local")' };
  }
  if (!isCommitSha(sha)) {
    return { ready: false, reason: `version.json's sha ${deployed} is not a commit sha` };
  }
  if (isAncestor(expected.toLowerCase(), sha)) return { ready: true, how: 'descendant' };
  return { ready: false, reason: `production serves ${sha}, which does not contain ${expected}` };
}

/** Runs git with `args` in the current directory and returns its exit status. */
export type Git = (args: readonly string[]) => number | null;

export const runGit: Git = args =>
  spawnSync('git', args, { stdio: 'ignore', timeout: 120_000 }).status;

/**
 * True when `ancestor` is an ancestor of (or the same commit as)
 * `descendant`, by `git merge-base --is-ancestor`. When git cannot answer
 * (exit 128: a commit is not in this clone), fetches both commits from
 * `origin` and asks once more. A shallow clone may not hold enough history to
 * see the link; fetch with full history (`fetch-depth: 0`) where it runs.
 */
export function isAncestorCommit(ancestor: string, descendant: string, git: Git = runGit): boolean {
  for (const sha of [ancestor, descendant]) {
    // Never hand git something that could be read as an option.
    if (!isCommitSha(sha)) throw new Error(`${sha} is not a full commit sha`);
  }
  const ask = () => git(['merge-base', '--is-ancestor', ancestor, descendant]);
  let status = ask();
  if (status === 0) return true;
  if (status === 1) return false;
  git(['fetch', '--quiet', '--no-tags', 'origin', ancestor, descendant]);
  status = ask();
  if (status === 0) return true;
  if (status === 1) return false;
  throw new Error(
    `git could not compare ${ancestor} and ${descendant} (exit ${status ?? 'killed'}), ` +
      'even after fetching both from origin'
  );
}

/**
 * What the web build reads (#568): web-deploy-prod.yml deploys production only
 * when one of these changed since the commit production serves
 * (tools/vercel/should-deploy.sh), so production keeps serving the last commit
 * that changed one. helpers.test.ts keeps this list equal to
 * tools/vercel/web-inputs.txt, the list the deploy decision reads.
 */
export const WEB_BUILD_PATHS = [
  'apps/web',
  'libs/api-specs',
  'vercel.json',
  'package.json',
  'package-lock.json',
  'nx.json',
  'tsconfig.base.json',
  '.github/workflows/web-deploy-prod.yml',
] as const;

/** Runs git with `args` in the current directory: its exit status and stdout. */
export type GitOutput = (args: readonly string[]) => {
  readonly status: number | null;
  readonly stdout: string;
};

export const runGitOutput: GitOutput = args => {
  const run = spawnSync('git', args, { encoding: 'utf8', timeout: 120_000 });
  return { status: run.status, stdout: run.stdout ?? '' };
};

/**
 * The newest commit at or before `sha` (`sha` itself, or one of its ancestors)
 * that changes {@link WEB_BUILD_PATHS}: the oldest commit production can serve
 * once web-deploy-prod.yml has deployed `sha` or skipped it. When git cannot
 * answer (`sha` is not in this clone), fetches it from `origin` and asks once
 * more. Needs full
 * history, like {@link isAncestorCommit}.
 */
export function newestWebCommit(sha: string, git: GitOutput = runGitOutput): string {
  if (!isCommitSha(sha)) throw new Error(`${sha} is not a full commit sha`);
  const ask = () => git(['rev-list', '-1', sha, '--', ...WEB_BUILD_PATHS]);
  let answer = ask();
  if (answer.status !== 0) {
    git(['fetch', '--quiet', '--no-tags', 'origin', sha]);
    answer = ask();
  }
  if (answer.status !== 0) {
    throw new Error(
      `git could not list the commits before ${sha} (exit ${answer.status ?? 'killed'}), ` +
        'even after fetching it from origin'
    );
  }
  const web = answer.stdout.trim().toLowerCase();
  if (!isCommitSha(web)) {
    throw new Error(`no commit at or before ${sha} changes ${WEB_BUILD_PATHS.join(', ')}`);
  }
  return web;
}

export interface WaitForBuildOptions {
  readonly versionUrl: string;
  readonly expectedSha: string;
  /**
   * The newest commit at or before the given one that changes the web build
   * ({@link newestWebCommit}). Production skips the commits after it, so the
   * wait is for this commit (or a later one), not the expected one.
   */
  readonly webCommitAtOrBefore: (sha: string) => string;
  /** The body of version.json; throw when it could not be read. */
  readonly fetchVersion: () => Promise<string>;
  readonly isAncestor: (ancestor: string, descendant: string) => boolean;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
}

export interface BuildWait {
  readonly servedSha: string;
  /** The commit waited for: the newest web commit at or before the expected one. */
  readonly webSha: string;
  readonly how: 'exact' | 'descendant';
  readonly waitedMs: number;
}

/**
 * Poll version.json every 15 s, for at most 15 min, until production serves
 * the newest commit at or before the expected one that changes the web build,
 * or a descendant of it. web-deploy-prod.yml skips a commit that changes
 * nothing web (#568), so it passes once production serves the web commit before it. On
 * timeout the error names the shas and why the last look did not count.
 */
export async function waitForBuild(options: WaitForBuildOptions): Promise<BuildWait> {
  const { intervalMs = 15_000, timeoutMs = 15 * 60_000 } = options;
  const started = options.now();
  const webSha = options.webCommitAtOrBefore(options.expectedSha).toLowerCase();
  const target =
    webSha === options.expectedSha.toLowerCase()
      ? options.expectedSha
      : `${webSha} (the newest commit at or before ${options.expectedSha} that changes the web build)`;
  // The last sha production reported, kept across a look that could not read it.
  let served: string | undefined;
  type Look =
    | { readonly ready: true; readonly servedSha: string; readonly how: 'exact' | 'descendant' }
    | { readonly ready: false; readonly reason: string };
  const look = async (): Promise<Look> => {
    try {
      served = parseVersionJson(await options.fetchVersion());
      const verdict = checkDeployedSha(served, webSha, (a, d) => options.isAncestor(a, d));
      return verdict.ready
        ? { ready: true, servedSha: served as string, how: verdict.how }
        : { ready: false, reason: verdict.reason };
    } catch (error) {
      return {
        ready: false,
        reason: `could not read it: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };
  const found = await poll<Look>({
    awaiting: `Production did not serve ${target} or a commit after it`,
    look,
    done: result => result.ready,
    capMs: timeoutMs,
    paceMs: intervalMs,
    render: last =>
      `${options.versionUrl} reported ${served ?? 'no sha'} (${last.ready ? 'ready' : last.reason})`,
    clock: options,
  });
  if (!found.ready) throw new Error('unreachable: poll returned a look that is not done');
  return {
    servedSha: found.servedSha,
    webSha,
    how: found.how,
    waitedMs: options.now() - started,
  };
}

// ---------------------------------------------------------------------------
// The pushed reading

/**
 * A Smoker Probe temperature (°F) no earlier run is likely to have left on screen:
 * 300.0 to 399.9, one decimal, picked from `seed` (the run's start time).
 * The synthetic curve stays near 225, so it never collides with that either.
 */
export function distinctiveSmokerF(seed: number): number {
  return 300 + (Math.abs(Math.trunc(seed)) % 1000) / 10;
}

/**
 * What the live panel shows for `fahrenheit` on a device with `unit`: the
 * web app's formatTemperature (apps/web/src/live/format.ts), one decimal.
 */
export function smokerText(fahrenheit: number, unit: TemperatureUnit | undefined): string {
  return `${displayTemperature(fahrenheit, unit)} ${unit === 'celsius' ? '°C' : '°F'}`;
}

type TemperatureUnit = 'fahrenheit' | 'celsius';

/**
 * `fahrenheit` as a number in the device's unit, one decimal: the web app's
 * toDisplayUnit (apps/web/src/live/format.ts), which the chart frame's
 * `data-smoker-lo` and `data-smoker-hi` are in.
 */
export function displayTemperature(fahrenheit: number, unit: TemperatureUnit | undefined): number {
  const value = unit === 'celsius' ? ((fahrenheit - 32) * 5) / 9 : fahrenheit;
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

// ---------------------------------------------------------------------------
// The dropped connection (#878)

/**
 * The Smoker Probe value (°F) of the Readings sent while the page's connection
 * is down. The run's other Readings are 300.0 to 399.9 °F
 * ({@link distinctiveSmokerF}), so the chart's Smoker line reaches it only
 * through those Readings.
 */
export const DIP_SMOKER_F = 150;

/**
 * simdevice's arguments for `count` dip Readings, stamped from `fromMs` (when
 * the connection was dropped) 500 ms apart and sent 200 ms apart: inside the
 * down window, and never long ahead of the runner's clock. Step 4 waits
 * past the claim's minute ({@link waitForFirstChartMinute}, #894), so
 * `fromMs` is in a minute the stored chart shows ({@link assertChartShows}).
 */
export function dipSimDeviceArgs(fromMs: number, count: number): string[] {
  return [
    '--count',
    String(count),
    '--interval',
    '200ms',
    '--smoker',
    String(DIP_SMOKER_F),
    '--start',
    new Date(fromMs).toISOString(),
    '--step',
    '500ms',
  ];
}

/** The start of the minute `ms` is in: the start of its 60 s chart bucket. */
export function minuteStart(ms: number): number {
  return Math.floor(ms / 60_000) * 60_000;
}

/**
 * The first minute GET /cooks/{cookId}/chart shows for a Device claimed at
 * `claimedAtMs`: the first whole minute at or after the claim (HAR-136,
 * `clampWindowToClaim` in apps/api/src/functions/cooks/get-cook-chart.ts).
 */
export function firstChartMinute(claimedAtMs: number): number {
  return Math.ceil(claimedAtMs / 60_000) * 60_000;
}

/**
 * #891: how far the runner's clock, which stamps the Readings, may be behind
 * the API's, which stamps `claimedAt`. Both are NTP-synced; 2 s is room for that.
 */
export const CHART_CLAIM_SKEW_MS = 2_000;

export interface WaitForFirstChartMinuteOptions {
  /** When the claim answered 201, on the runner's clock: at or after the stored `claimedAt`. */
  readonly claimedAt: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

/**
 * #894: wait, once, right after the claim and before the Cook starts, until
 * the runner's clock reaches the first minute the stored chart shows
 * ({@link firstChartMinute}), so every Reading of the run (step 6's and the
 * dip) lands in a minute the chart holds. The API's `claimedAt` may be up to
 * {@link CHART_CLAIM_SKEW_MS} after `claimedAt` on the runner's clock, and
 * that can carry it past a minute boundary, so the allowance is added before
 * rounding up. At most a minute and the skew allowance after the claim; no
 * wait when the clock is already past it.
 */
export async function waitForFirstChartMinute(
  options: WaitForFirstChartMinuteOptions
): Promise<{ waitedMs: number }> {
  const ahead = options.claimedAt - options.now();
  if (ahead > 0) {
    throw new Error(`the claim's time is ${ahead} ms ahead of the clock it is waited on`);
  }
  const waitMs = firstChartMinute(options.claimedAt + CHART_CLAIM_SKEW_MS) - options.now();
  if (waitMs <= 0) return { waitedMs: 0 };
  await options.sleep(waitMs);
  return { waitedMs: waitMs };
}

/**
 * #894: fail, naming `what`, when Readings stamped from `fromMs` would fall
 * before the first minute the stored chart shows for a claim at `claimedAt`
 * (runner's clock, with {@link CHART_CLAIM_SKEW_MS} added as in
 * {@link waitForFirstChartMinute}). Step 4's wait makes this always hold;
 * the check says so plainly if a later change breaks that.
 */
export function assertChartShows(claimedAt: number, fromMs: number, what: string): void {
  const first = firstChartMinute(claimedAt + CHART_CLAIM_SKEW_MS);
  if (fromMs < first) {
    throw new Error(
      `${what} start at ${new Date(fromMs).toISOString()}, before ` +
        `${new Date(first).toISOString()}, the first minute the stored chart shows for the claim ` +
        'at step 4: step 4 must wait past the claim minute (waitForFirstChartMinute, #894)'
    );
  }
}

/** The parts of GET /cooks/{cookId}/chart the proof reads. */
export interface StoredChart {
  readonly points?: readonly { readonly smoker?: { readonly min?: number } }[];
}

/** Whether a point of `chart` has `fahrenheit` as its Smoker min (to 0.05 °F). */
export function storedChartHoldsSmoker(chart: StoredChart, fahrenheit: number): boolean {
  return (chart.points ?? []).some(
    point => point.smoker?.min !== undefined && Math.abs(point.smoker.min - fahrenheit) < 0.05
  );
}

/** One GET /cooks/{cookId}/chart: its status, and its body when it answered 200. */
export interface ChartRead {
  readonly status: number;
  readonly chart?: StoredChart;
}

export interface WaitForStoredDipOptions {
  /** Throw when the request failed. */
  readonly readChart: () => Promise<ChartRead>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

const DIP_POLL_INTERVAL_MS = 1_000;
/** The rollup's change feed polls every 30 s once drained (`feedPollDelay`, rollup-temperatures.ts). */
const DIP_POLL_TIMEOUT_MS = 60_000;

/**
 * Read the stored chart every second, for at most 60 s, until a point holds
 * the {@link DIP_SMOKER_F} dip: the Readings sent while the page was down have
 * been rolled up, so the page's catch-up can draw them. On timeout the error
 * names the last answer and its lowest Smoker value.
 */
export async function waitForStoredDip(
  options: WaitForStoredDipOptions
): Promise<{ waitedMs: number; reads: number }> {
  const started = options.now();
  let reads = 0;
  const look = async (): Promise<{ readonly held: boolean; readonly said: string }> => {
    reads += 1;
    try {
      const read = await options.readChart();
      if (read.status === 200 && read.chart && storedChartHoldsSmoker(read.chart, DIP_SMOKER_F)) {
        return { held: true, said: `answered ${read.status} with the dip` };
      }
      const mins = (read.chart?.points ?? []).flatMap(p =>
        p.smoker?.min === undefined ? [] : [p.smoker.min]
      );
      return {
        held: false,
        said:
          `answered ${read.status}` +
          (mins.length > 0 ? `, its lowest Smoker ${Math.min(...mins)} °F` : ''),
      };
    } catch (error) {
      return {
        held: false,
        said: `failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };
  await poll({
    awaiting: `GET /cooks/{cookId}/chart did not hold the ${DIP_SMOKER_F} °F dip`,
    look,
    done: result => result.held,
    capMs: DIP_POLL_TIMEOUT_MS,
    paceMs: DIP_POLL_INTERVAL_MS,
    render: last => `(${reads} reads; the last ${last.said})`,
    clock: options,
  });
  return { waitedMs: options.now() - started, reads };
}

/**
 * #880: the reading interval (s) the proof sets on its Device before the Cook
 * page opens (PATCH /devices/{id}), so the page's Live window is short.
 */
export const PROOF_READING_INTERVAL_S = 10;
/**
 * The Live window at {@link PROOF_READING_INTERVAL_S}: 3 reading intervals,
 * the contract's `LiveWindowIntervals` that the web panel reads
 * (apps/web/src/live/live-panel-model.ts). helpers.test.ts fails when they part.
 */
export const PROOF_LIVE_WINDOW_MS = 3 * PROOF_READING_INTERVAL_S * 1000;

/** One read of the live panel: its data-state and its badge's text. */
export interface PanelRead {
  readonly state: string | null;
  readonly badge: string | null;
}

export interface WaitForPanelLeftLiveOptions {
  /** Throw when the page could not be read. */
  readonly readPanel: () => Promise<PanelRead>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

const LEFT_LIVE_POLL_MS = 500;
/**
 * The Live window, then one GET /devices/{id} (the panel reads the Device's
 * state when it stops being Live) and a render: the proof's 30 s app bound.
 */
const LEFT_LIVE_TIMEOUT_MS = PROOF_LIVE_WINDOW_MS + 30_000;

/**
 * #880: read the live panel every 500 ms, for at most the Live window plus
 * 30 s, until it says Online or Offline with the Reading's age: data-state
 * `online` or `offline` and a badge of the same word matching
 * {@link LAST_READING_TEXT}. Started when the Readings stop. On timeout the
 * error names the last thing the panel said.
 */
export async function waitForPanelLeftLive(
  options: WaitForPanelLeftLiveOptions
): Promise<{ waitedMs: number; badge: string; ageMs: number }> {
  const started = options.now();
  let reads = 0;
  type Look =
    | { readonly left: true; readonly badge: string; readonly ageMs: number }
    | { readonly left: false; readonly said: string };
  const look = async (): Promise<Look> => {
    reads += 1;
    try {
      const { state, badge } = await options.readPanel();
      const text = (badge ?? '').trim();
      const word = LAST_READING_TEXT.exec(text)?.[1];
      const ageMs = lastReadingAgeMs(text);
      if (
        (state === 'online' || state === 'offline') &&
        word?.toLowerCase() === state &&
        ageMs !== null
      ) {
        return { left: true, badge: text, ageMs };
      }
      return { left: false, said: `data-state ${state ?? 'none'}, badge "${badge ?? ''}"` };
    } catch (error) {
      return {
        left: false,
        said: `failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };
  const found = await poll<Look>({
    awaiting: 'the live panel did not change from Live to Online or Offline with the Reading age',
    look,
    done: result => result.left,
    capMs: LEFT_LIVE_TIMEOUT_MS,
    paceMs: LEFT_LIVE_POLL_MS,
    render: last => `(${reads} reads; the last ${last.left ? `badge "${last.badge}"` : last.said})`,
    clock: options,
  });
  if (!found.left) throw new Error('unreachable: poll returned a look that is not done');
  return { waitedMs: options.now() - started, badge: found.badge, ageMs: found.ageMs };
}

/**
 * A claim code as simdevice prints it (HAR-134): `XXXX-XXXX-XXXX` in Crockford
 * base32 (no I, L, O or U), not inside a longer dashed or alphanumeric run, so
 * the middle of a UUID is not one.
 */
const CLAIM_CODE =
  /(?<![0-9A-Za-z-])[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}(?![0-9A-Za-z-])/g;

/** `text` with everything shaped like a claim code replaced. Whoever holds a
 *  device's unused claim code can claim it, and nobody knows it in advance. */
export function maskClaimCodes(text: string): string {
  return text.replace(CLAIM_CODE, '[redacted]');
}

/** `text` with every secret replaced, for anything a child process wrote.
 *  HAR-138: then anything shaped like a claim code too. */
export function redact(text: string, secrets: readonly string[]): string {
  return maskClaimCodes(
    secrets
      .filter(secret => secret.length >= 4)
      .reduce((out, secret) => out.split(secret).join('[redacted]'), text)
  );
}

/** simdevice's exit code when the device has not minted a claim code yet. */
export const EXIT_NO_CLAIM = 3;

export type ClaimState = 'unclaimed' | 'claimed' | 'expired';

/** The line `simdevice claim-code` prints. `claimCode` and `expiresAt` only
 *  while the code is `unclaimed`. */
export interface ClaimCodeLine {
  readonly deviceId: string;
  readonly state: ClaimState;
  readonly claimCode?: string;
  readonly expiresAt?: string;
}

/** Exit {@link EXIT_NO_CLAIM}: no claim file in the state dir yet. */
export interface NoClaimYet {
  readonly state: 'no-claim-yet';
}

/** A `simdevice claim-code` run that failed. Carries the exit code and stderr
 *  (claim codes masked), never stdout. */
export class ClaimCodeError extends Error {
  override name = 'ClaimCodeError';
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly stderr: string
  ) {
    super(message);
  }
}

const CLAIM_STATES: readonly string[] = ['unclaimed', 'claimed', 'expired'];

/**
 * What a finished `simdevice claim-code` run means: exit 0 with one
 * claim-code JSON line is that line; exit 3 is {@link NoClaimYet}; anything
 * else throws a {@link ClaimCodeError} whose message holds the exit code and
 * stderr's first 500 characters, never stdout.
 */
export function claimCodeResult(
  exitCode: number | null,
  stdout: string,
  stderr: string
): ClaimCodeLine | NoClaimYet {
  const err = maskClaimCodes(stderr.trim()).slice(0, 500);
  const said = err === '' ? '' : `: ${err}`;
  if (exitCode === EXIT_NO_CLAIM) return { state: 'no-claim-yet' };
  if (exitCode !== 0) {
    throw new ClaimCodeError(
      `simdevice claim-code exited ${exitCode ?? '(killed)'}${said}`,
      exitCode,
      err
    );
  }
  const lines = stdout.split('\n').filter(line => line.trim() !== '');
  let line: Record<string, unknown> | null = null;
  try {
    line = lines.length === 1 ? (JSON.parse(lines[0]) as Record<string, unknown> | null) : null;
  } catch {
    line = null;
  }
  if (
    !line ||
    typeof line !== 'object' ||
    typeof line['deviceId'] !== 'string' ||
    typeof line['state'] !== 'string' ||
    !CLAIM_STATES.includes(line['state']) ||
    (line['claimCode'] !== undefined && typeof line['claimCode'] !== 'string') ||
    (line['expiresAt'] !== undefined && typeof line['expiresAt'] !== 'string')
  ) {
    throw new ClaimCodeError(
      'simdevice claim-code exited 0 but did not print one claim-code JSON line ' +
        '(stdout not shown: it can hold the claim code)',
      exitCode,
      err
    );
  }
  return {
    deviceId: line['deviceId'],
    state: line['state'] as ClaimState,
    ...(line['claimCode'] !== undefined ? { claimCode: line['claimCode'] as string } : {}),
    ...(line['expiresAt'] !== undefined ? { expiresAt: line['expiresAt'] as string } : {}),
  };
}

/**
 * A connected panel shows the Device's state (#297): `live`, `online`,
 * `offline` or `unknown` ("Status unknown").
 */
const CONNECTED_STATES: ReadonlySet<string> = new Set(['live', 'online', 'offline', 'unknown']);

/**
 * Whether the cook page's live panel is connected to the hub, from its
 * `data-state` and badge text (docs/applications/web-app.md, "Live panel").
 *
 * A connected panel shows the Device's state: `live`, `online`, `offline` or
 * `unknown`, whatever its Reading's age (a standing device the last run left
 * a reading on opens Online or Offline). `connecting`, `reconnecting`,
 * `signed-out` and anything else are not connected.
 * Returns `connected`, or what the panel shows, for the failure message.
 */
export function livePanelConnection(state: string | null, badge: string | null): string {
  if (state !== null && CONNECTED_STATES.has(state)) return 'connected';
  return `not connected (data-state ${state ?? 'none'}, badge "${(badge ?? '').trim()}")`;
}

/**
 * Whether the panel has stopped trying: "Sign in again" means negotiate
 * answered 401, after which the app tries nothing more
 * (apps/web/src/live/live-connection.ts). Waiting longer cannot connect it.
 */
export function livePanelGaveUp(state: string | null, badge: string | null): boolean {
  return state === 'signed-out' && (badge ?? '').trim() === 'Sign in again';
}

/**
 * #297: a device row's text when the Device has sent a Reading and its state
 * is known: "Live · last Reading <age> ago", "Online · …" or "Offline · …",
 * the age in the app's duration style ("12 s", "3 min 4 s", "2 h 5 min";
 * apps/web/src/devices/connection.ts). "Online · no Readings yet" and
 * "Status unknown" (with or without an age) do not match.
 */
export const LAST_READING_TEXT =
  /^(Live|Online|Offline) · last Reading (\d+ s|\d+ min \d+ s|\d+ h \d+ min) ago$/;

/** How far the device's clock may be behind the runner's (the API proof's CLOCK_SKEW_MS). */
export const LAST_HEARD_SKEW_MS = 5 * 60_000;

/**
 * #297: the age a {@link LAST_READING_TEXT} row text states, in ms; `null`
 * when the text does not match. The app floors the age to its unit, so this
 * is never more than the true age.
 */
export function lastReadingAgeMs(text: string): number | null {
  const age = LAST_READING_TEXT.exec(text.trim())?.[2];
  if (age === undefined) return null;
  const n = age.match(/\d+/g)!.map(Number);
  if (age.endsWith(' s') && n.length === 1) return n[0] * 1000;
  if (age.endsWith(' s')) return (n[0] * 60 + n[1]) * 1000;
  return (n[0] * 60 + n[1]) * 60_000;
}

/**
 * HAR-143, #297: whether a row that says the latest Reading is `ageMs` old,
 * read at `readAt`, is about a Reading at or after `since` (both epoch ms on
 * the runner's clock), allowing {@link LAST_HEARD_SKEW_MS} for the device's
 * clock. An age older than that is an earlier run's Reading, not this run's.
 */
export function heardSince(ageMs: number, readAt: number, since: number): boolean {
  return readAt - ageMs >= since - LAST_HEARD_SKEW_MS;
}

/**
 * #919: what the web app's API client warns in the console before it sends a
 * request again that got no answer (apps/web/src/api/request-policy.ts):
 * `MeatGeek API: <method> <path> got no answer; sending it once more`.
 */
const RETRY_WARNING = 'got no answer; sending it once more';

/** #919: whether a console message of `type` is the API client's retry warning. */
export function isRetryWarning(type: string, text: string): boolean {
  return type === 'warning' && text.startsWith('MeatGeek API: ') && text.endsWith(RETRY_WARNING);
}
