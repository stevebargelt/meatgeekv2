import { expect, test, type Locator, type Page, type Response, type Route } from '@playwright/test';
import {
  assertChartShows,
  describeExit,
  DIP_SMOKER_F,
  minuteStart,
  pathAndHome,
  readClaimCode,
  sendDip,
  simDeviceEnv,
  startSimDevice,
  waitForFirstChartMinute,
  type SimDeviceExit,
  type StartedSimDevice,
} from '@meatgeekv2/live-proofs';
import { ConnectionSwitch } from './connection-switch';
import {
  displayTemperature,
  distinctiveSmokerF,
  smokerText,
  acceptedBuilds,
  heardSince,
  isRetryWarning,
  LAST_HEARD_SKEW_MS,
  lastReadingAgeMs,
  PROOF_LIVE_WINDOW_MS,
  PROOF_READING_INTERVAL_S,
  readLiveEnv,
  waitForBuild,
  waitForDeviceRowState,
  waitForPanelLeftLive,
  waitForStoredDip,
  type LiveEnv,
  type StoredChart,
} from './helpers';
import { expectLivePanelConnected } from './live-panel';
import { ApiConnections, REQUEST_TIME_LIMIT_MS, watchApiConnections } from './resend-connection';
import { signInWithMicrosoft } from './microsoft-sign-in';

/**
 * The live browser proof (HAR-99): on the production web app, the acceptance
 * user signs in through Microsoft's real pages with a TOTP code, claims the
 * web device with the code it reports (HAR-141), starts a cook on it, sees a
 * reading simdevice pushes through IoT Hub and SignalR, sees the live panel go
 * from Live to Online or Offline once the Readings stop (#880), stops the cook, sees
 * on the devices page the Device's state and latest Reading's age (#297),
 * releases the device, and sees a request that got no answer sent once more on
 * a new connection (#1043). See "Live browser proof" in
 * docs/development/live-acceptance.md.
 *
 * Nothing secret is written out: no password, TOTP secret or code, claim
 * code or token. Trace, video and Playwright's own failure
 * screenshot and page snapshot are off (playwright.live.config.ts); this file
 * takes a screenshot on failure only once sign-in has finished, because the
 * sign-in pages show the UPN and what was typed, and never on the claim page,
 * whose form can hold the claim code.
 */

const DEVICE_NAME = 'Web acceptance smoker';
/**
 * Every bound below is a row of "Real-time waits" in
 * docs/development/live-acceptance.md, with the runs it was measured on.
 */
const PUSH_TIMEOUT_MS = 60_000;
/** #878: the page's connection back after the release. While it is down, the
 *  SignalR client's own reconnect tries after 0, 2, 10 and 30 s, then the app
 *  negotiates again after 2, 5, 10, then every 30 s (live-connection.ts), so
 *  the next try after the release comes within about 30 s. */
const RECONNECT_TIMEOUT_MS = 45_000;
/** #878: one GET /cooks/{cookId}/chart of the stored-dip wait. */
const CHART_READ_TIMEOUT_MS = 10_000;
/** #878: the dip's simdevice run, killed after this. */
const DIP_SEND_TIMEOUT_MS = 60_000;
/** #878: how many Readings are sent while the page is down. */
const DIP_COUNT = 6;
/** The app-side waits after sign-in: the header, GET /devices, GET /cooks, a claim, a release,
 *  the device row's connection text. */
const APP_TIMEOUT_MS = 30_000;
const APP_TIMEOUT_S = APP_TIMEOUT_MS / 1000;
/** simdevice's own bound on the twin sync before the claim (`--twin --timeout`). */
const TWIN_SYNC_TIMEOUT = '60s';
/** #1045: step 13's wait for the resend's answer: the held attempt's time limit, then one API read. */
const RESEND_TIMEOUT_MS = REQUEST_TIME_LIMIT_MS + APP_TIMEOUT_MS;
/** The claim page: its form can hold the claim code, so no screenshot is taken there. */
const CLAIM_PATH = '/devices/claim';

/** One line of the run's log. Only METRIC lines and plain notes, never a value from env. */
const log = (line: string) => console.log(line);

interface DeviceSummary {
  id: string;
  name: string;
  configuration?: { temperatureUnit?: 'fahrenheit' | 'celsius'; pollingInterval?: number };
}
interface CookSummary {
  id: string;
  deviceId: string;
  name: string;
}

let env: LiveEnv;
let signedIn = false;

test.beforeAll(() => {
  // global-setup.ts has checked these already; this is the typed copy.
  env = readLiveEnv(process.env);
});

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus || !signedIn || page.isClosed()) return;
  // After sign-in only: the app's pages show no typed secret, except the claim
  // page, whose form can still hold the claim code.
  const at = new URL(page.url());
  if (at.origin !== env.webBaseUrl) return;
  if (at.pathname === CLAIM_PATH) {
    log('No failure screenshot: the claim page can show the claim code');
    return;
  }
  // HAR-101: to a file in the test's output dir, which CI uploads. An
  // attachment given as a `body` is held in memory only, and the list
  // reporter never writes it out.
  const path = testInfo.outputPath('failure.png');
  const taken = await page
    .screenshot({ path, fullPage: true })
    .then(() => true)
    .catch(() => false);
  if (taken) await testInfo.attach('failure', { path, contentType: 'image/png' });
});

/** Keeps the newest response to each API route the proof watches. */
class ApiWatch {
  devices?: Response;
  activeCooks?: Response;
  /** #919: requests the app's API client sent once more after no answer. */
  retries = 0;
  /** #1045: of those, the ones step 13 caused on purpose. */
  forcedRetries = 0;
  /** The page's own Authorization header, for cleanup only. Never printed. */
  bearer?: string;

  constructor(
    page: Page,
    private readonly apiBaseUrl: string
  ) {
    page.on('console', message => {
      if (isRetryWarning(message.type(), message.text())) this.retries += 1;
    });
    page.on('request', request => {
      if (!request.url().startsWith(`${this.apiBaseUrl}/`)) return;
      const authorization = request.headers()['authorization'];
      if (authorization?.startsWith('Bearer ')) this.bearer = authorization;
    });
    page.on('response', response => {
      const request = response.request();
      if (request.method() !== 'GET' || !response.url().startsWith(`${this.apiBaseUrl}/`)) return;
      const url = new URL(response.url());
      const path = url.pathname.slice(new URL(this.apiBaseUrl).pathname.length);
      if (path === '/devices') this.devices = response;
      if (path === '/cooks' && url.searchParams.get('status') === 'active') {
        this.activeCooks = response;
      }
    });
  }
}

test('live: sign in with TOTP, claim the device, start a cook, see a pushed reading, stop it, release the device', async ({
  page,
}, testInfo) => {
  const appOrigin = env.webBaseUrl;
  let cookId: string | undefined;
  let cookStopped = false;
  /** This run claimed the device and has not released it yet. */
  let claimed = false;
  let sim: StartedSimDevice | undefined;
  /** simdevice's whole environment: PATH, HOME and the web Device's DPS variables (#953). */
  const simEnv = simDeviceEnv(pathAndHome(process.env), env.simdevice);
  let api: ApiWatch | undefined;
  let apiBaseUrl = '';
  let connection: ConnectionSwitch | undefined;
  let connections: ApiConnections | undefined;

  try {
    await test.step('1. wait for the build', async () => {
      const versionUrl = `${appOrigin}/version.json`;
      const waited = await waitForBuild({
        versionUrl,
        expectedSha: env.expectedSha,
        // #568: production skips a commit that changes nothing the web build
        // reads; the staging host (#917) serves exactly this commit's build.
        ...acceptedBuilds(env.stagedBuild),
        fetchVersion: async () => {
          const response = await fetch(versionUrl, { cache: 'no-store', headers: env.webHeaders });
          if (!response.ok) throw new Error(`GET ${versionUrl} answered ${response.status}`);
          return response.text();
        },
        sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
        now: () => Date.now(),
      });
      if (waited.webSha !== env.expectedSha) {
        log(
          `${env.expectedSha} changes nothing the web build reads, so production skips it; ` +
            `the newest web commit at or before it is ${waited.webSha}`
        );
      }
      log(
        `${env.stagedBuild ? 'The staging host' : 'Production'} serves ${waited.servedSha}` +
          (waited.how === 'exact' ? '' : `, which contains ${waited.webSha}`)
      );
      log(`METRIC web-deploy-wait-s ${Math.round(waited.waitedMs / 1000)}`);

      // The API the deployed app calls, from the deployed app's own config.
      const config = await fetch(`${appOrigin}/config.json`, {
        cache: 'no-store',
        headers: env.webHeaders,
      });
      expect(config.ok, `GET ${appOrigin}/config.json answered ${config.status}`).toBe(true);
      apiBaseUrl = ((await config.json()) as { apiBaseUrl: string }).apiBaseUrl.replace(/\/+$/, '');
      api = new ApiWatch(page, apiBaseUrl);
      // #878: before the cook page opens its connection, so step 9 can drop it.
      connection = await ConnectionSwitch.install(page, apiBaseUrl);
      // #1045: before the first API request, so step 13 sees every connection the page used.
      connections = new ApiConnections(apiBaseUrl);
      await watchApiConnections(page, connections);
    });
    const watch = api as ApiWatch;

    await test.step('2. sign in on the real Microsoft pages', async () => {
      // #917: the staging host's Deployment Protection bypass, on the web
      // app's own requests only (not the API's nor Microsoft's). Playwright
      // routes no followed redirect, so the return from Microsoft relies on
      // the bypass cookie these headers ask Vercel to set (#1054).
      if (Object.keys(env.browserWebHeaders).length > 0) {
        await page.route(`${appOrigin}/**`, route =>
          route.continue({ headers: { ...route.request().headers(), ...env.browserWebHeaders } })
        );
      }
      await page.goto(appOrigin);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await signInWithMicrosoft(page, {
        upn: env.upn,
        password: env.password,
        totpSecret: env.totpSecret,
        appOrigin,
        note: log,
        // HAR-121: next to failure.png, which CI uploads. Text only, scrubbed.
        diagnosticPath: testInfo.outputPath('sign-in-diagnostic.txt'),
      });
      await expect(
        page.getByRole('banner').locator('.user-name'),
        `the app header did not show the signed-in user within ${APP_TIMEOUT_S} s`
      ).toHaveText(/\S/, { timeout: APP_TIMEOUT_MS });
      signedIn = true;
      await expect
        .poll(() => watch.devices?.status(), {
          message: `GET /devices did not answer 200 within ${APP_TIMEOUT_S} s of sign-in`,
          timeout: APP_TIMEOUT_MS,
        })
        .toBe(200);
    });

    const row = page
      .getByRole('row')
      .filter({ has: page.locator('code').getByText(env.deviceId, { exact: true }) });

    await test.step('3. clean slate: release the device if an earlier run left it claimed', async () => {
      const listed = ((await watch.devices?.json()) as { devices: DeviceSummary[] }).devices;
      if (!listed.some(d => d.id === env.deviceId)) {
        log(`Device ${env.deviceId} is not the acceptance user's: nothing to release`);
        return;
      }
      log(`Device ${env.deviceId} is still the acceptance user's from an earlier run`);
      // Release answers 409 COOK_ACTIVE while a cook runs: stop a leftover first.
      await expect
        .poll(() => watch.activeCooks?.status(), {
          message: `GET /cooks?status=active did not answer 200 within ${APP_TIMEOUT_S} s`,
          timeout: APP_TIMEOUT_MS,
        })
        .toBe(200);
      const active = ((await watch.activeCooks?.json()) as { cooks: CookSummary[] }).cooks;
      const leftover = active.find(cook => cook.deviceId === env.deviceId);
      if (leftover) {
        log(`Stopping cook ${leftover.id}, left running on ${env.deviceId}`);
        await row.getByRole('link', { name: /^Cooking: / }).click();
        await expect(page).toHaveURL(`${appOrigin}/cooks/${encodeURIComponent(leftover.id)}`);
        await stopThroughUi(page);
        await openDevicesPage(page);
      }
      await releaseThroughUi(page, row, apiBaseUrl, env.deviceId);
      log(`Released device ${env.deviceId}`);
    });

    let device: DeviceSummary | undefined;
    /** When step 4's twin sync began, on the runner's clock (HAR-143, step 11). */
    let syncedFrom: number | undefined;
    /** When step 4's claim answered 201, on the runner's clock (#894, steps 6 and 9). */
    let claimedAt: number | undefined;
    await test.step('4. claim the web device with its code, and set its reading interval to 10 s', async () => {
      // A full twin sync: a device released since its last sync (step 3, or
      // an earlier run's end) sees the new claim generation and mints a code.
      syncedFrom = Date.now();
      const twinSync = () => {
        const sync = startSimDevice(
          env.simdeviceBin,
          ['--twin', '--count', '0', '--timeout', TWIN_SYNC_TIMEOUT],
          simEnv
        );
        sim = sync;
        return sync.exit;
      };
      let synced = await twinSync();
      // #1085: IoT Hub has held the twin subscribe past the 60 s bound
      // ("subscribe to twin topics: context canceled"), so a failed sync runs
      // once more; the claim code is read from the state dir after it.
      const syncRetried = synced.code !== 0;
      if (syncRetried) {
        log(`The twin sync failed (${simError(synced).message}); running it once more`);
        synced = await twinSync();
      }
      log(`METRIC web-twin-sync-retries ${syncRetried ? 1 : 0}`);
      expect(synced.code, `the twin sync failed: ${simError(synced).message}`).toBe(0);

      // A secret until used: never logged, never in an expect's message.
      const read = await readClaimCode(env.simdeviceBin, env.simdevice.stateDir);
      if (read.state !== 'unclaimed' || read.claimCode === undefined) {
        throw new Error(
          `simdevice claim-code reports ${read.state} for ${env.deviceId} after a twin sync, so ` +
            'there is no code to claim with. ' +
            (read.state === 'claimed'
              ? 'Its code was used and the device not released, yet it is not on the ' +
                "acceptance user's devices page: another user holds it. Release it as that user."
              : 'Expected unclaimed, with a code.')
        );
      }
      const claimCode = read.claimCode;

      await page.goto(`${appOrigin}${CLAIM_PATH}?deviceId=${encodeURIComponent(env.deviceId)}`);
      const form = page.getByRole('form', { name: 'Claim a device' });
      await expect(
        form.getByLabel('Device ID'),
        'the claim page did not take ?deviceId='
      ).toHaveValue(env.deviceId);
      await form.getByLabel('Claim code').fill(claimCode);
      await form.getByLabel('Name', { exact: true }).fill(DEVICE_NAME);
      const answered = page
        .waitForResponse(
          r => r.request().method() === 'POST' && r.url() === `${apiBaseUrl}/devices/claim`,
          { timeout: APP_TIMEOUT_MS }
        )
        .catch(() => {
          throw new Error(
            `POST /devices/claim (claiming ${env.deviceId}) did not answer within ${APP_TIMEOUT_S} s`
          );
        });
      await form.getByRole('button', { name: 'Claim device' }).click();
      const status = (await answered).status();
      if (status === 403) {
        throw new Error(
          `POST /devices/claim refused ${env.deviceId} (403) with the code the device just ` +
            `reported: ${await whyRefused(apiBaseUrl, env.deviceId, watch.bearer)}`
        );
      }
      expect(status, `claiming ${env.deviceId} answered ${status}, expected 201`).toBe(201);
      claimed = true;
      // #894: after the API stored claimedAt; the end of this step waits past its minute.
      claimedAt = Date.now();
      log(`Claimed device ${env.deviceId}`);

      await expect(page, 'a successful claim did not open the devices page').toHaveURL(
        `${appOrigin}/`
      );
      await expect(row, `${env.deviceId} is not on the devices page after the claim`).toBeVisible();
      // Read now: Chromium may drop a response body once the page moves on.
      const devices = ((await watch.devices?.json()) as { devices: DeviceSummary[] }).devices;
      device = devices.find(d => d.id === env.deviceId);

      // #880: Live lasts 3 reading intervals after the last Reading, so step 7
      // waits 30 s, not 90 s. Set before step 5 opens the Cook page, whose live
      // panel reads the interval once. A claim stores the default again, so
      // the next run starts from 30 s.
      const patched = await fetch(`${apiBaseUrl}/devices/${encodeURIComponent(env.deviceId)}`, {
        method: 'PATCH',
        headers: { authorization: watch.bearer ?? '', 'content-type': 'application/json' },
        body: JSON.stringify({ configuration: { pollingInterval: PROOF_READING_INTERVAL_S } }),
        signal: AbortSignal.timeout(APP_TIMEOUT_MS),
      });
      expect(
        patched.status,
        `PATCH /devices/${env.deviceId} (its reading interval) answered ${patched.status}, expected 200`
      ).toBe(200);
      const stored: DeviceSummary = await patched.json();
      device = stored;
      expect(
        stored.configuration?.pollingInterval,
        `PATCH /devices/${env.deviceId} did not store a ${PROOF_READING_INTERVAL_S} s reading interval`
      ).toBe(PROOF_READING_INTERVAL_S);
      log(`Set ${env.deviceId}'s reading interval to ${PROOF_READING_INTERVAL_S} s`);

      // #894: the stored chart starts at the first whole minute after the claim
      // (HAR-136), and step 9's catch-up redraws from it, so every Reading of
      // the run must come after that minute starts. Wait once, before the Cook.
      const pastClaim = await waitForFirstChartMinute({ claimedAt });
      log(`Waited ${pastClaim.waitedMs} ms for the first minute the stored chart shows`);
    });

    const cookName = `acceptance web ${env.runId}`;
    const panel = page.getByTestId('cook-live-panel');

    await test.step('5. start a cook', async () => {
      await row.getByRole('button', { name: 'Start cook' }).click();
      const form = page.getByRole('form', { name: /^Start a cook on / });
      await form.getByLabel('Name', { exact: true }).fill(cookName);
      await form.getByLabel('Smoker target (°F)').fill('225');
      await form.getByRole('button', { name: 'Start', exact: true }).click();
      await expect(page, 'starting the cook did not open its page').toHaveURL(
        new RegExp(`^${escapeRegExp(appOrigin)}/cooks/[^/]+$`)
      );
      cookId = decodeURIComponent(new URL(page.url()).pathname.split('/').pop() as string);
      log(`Started cook ${cookId} (${cookName})`);
      await expect(page.getByRole('heading', { name: cookName })).toBeVisible();
      // A standing device keeps the last run's reading, so a connected panel
      // can open not Live. Step 6 proves a fresh reading arrives.
      await expectLivePanelConnected(panel, APP_TIMEOUT_MS);
    });

    /** Step 6's Smoker Probe value (°F). */
    let pushedSmokerF = 0;
    /** The badge when step 6 saw the panel Live, and when step 6 began (runner's clock). */
    let liveBadge = '';
    let pushFrom = 0;
    await test.step('6. a pushed reading reaches the screen', async () => {
      const unit = device?.configuration?.temperatureUnit;
      pushFrom = Date.now();
      if (claimedAt === undefined) throw new Error('step 4 did not record when the claim answered');
      assertChartShows(claimedAt, pushFrom, "step 6's Readings");
      const smokerF = distinctiveSmokerF(pushFrom);
      pushedSmokerF = smokerF;
      const expected = smokerText(smokerF, unit);
      log(`Sending 10 readings as ${env.deviceId} with smoker ${smokerF} °F`);

      const run = startSimDevice(
        env.simdeviceBin,
        ['--count', '10', '--interval', '1s', '--smoker', String(smokerF)],
        simEnv
      );
      sim = run;
      // The browser's own clock when the panel first showed the value, and its badge then.
      const shown = page
        .waitForFunction(
          text => {
            const live = document.querySelector('[data-testid="cook-live-panel"]');
            const smoker = live?.querySelector('[data-channel="smoker"] dd');
            const badge = live?.querySelector('[data-testid="live-badge"]')?.textContent ?? '';
            return live?.getAttribute('data-state') === 'live' && smoker?.textContent === text
              ? { at: Date.now(), badge }
              : false;
          },
          expected,
          { polling: 100, timeout: PUSH_TIMEOUT_MS }
        )
        .then(handle => handle.jsonValue() as Promise<{ at: number; badge: string }>);
      const failedSend = run.exit.then(result =>
        result.code === 0 ? new Promise<never>(() => undefined) : Promise.reject(simError(result))
      );
      let shownAt: number;
      try {
        ({ at: shownAt, badge: liveBadge } = await Promise.race([shown, failedSend]));
      } catch (error) {
        const smoker = await panel
          .locator('[data-channel="smoker"] dd')
          .textContent()
          .catch(() => null);
        const state = await panel.getAttribute('data-state').catch(() => null);
        throw new Error(
          `The live panel did not show smoker ${expected} within ${PUSH_TIMEOUT_MS / 1000} s ` +
            `(it shows ${smoker ?? 'nothing'}, data-state ${state ?? 'none'}): ` +
            (error instanceof Error ? error.message : String(error))
        );
      }
      const first = await run.first;
      log(`METRIC web-push-ms ${Math.max(0, shownAt - Date.parse(first.timestamp))}`);

      const exit = await run.exit;
      expect(exit.code, simError(exit).message).toBe(0);
      expect(exit.count, 'simdevice did not report 10 sent readings').toBe(10);
    });

    await test.step('7. the live panel goes from Live to Online or Offline once the Readings stop (#880)', async () => {
      // Step 6 saw the panel Live; its badge then said so with the Reading's age.
      expect(
        liveBadge,
        'while the Readings arrived, the badge did not say "Live · last Reading <age> ago"'
      ).toMatch(/^Live · last Reading .+ ago$/);
      expect(
        lastReadingAgeMs(liveBadge),
        `the Live badge "${liveBadge}" has no Reading age`
      ).not.toBeNull();
      // Step 6's simdevice has exited: no more Readings. The panel stops being
      // Live 30 s after the last one, then reads the Device's state.
      const left = await waitForPanelLeftLive({
        readPanel: async () => ({
          state: await panel.getAttribute('data-state', { timeout: 1_000 }),
          badge: await panel.getByTestId('live-badge').textContent({ timeout: 1_000 }),
        }),
        sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
        now: () => Date.now(),
      });
      const readAt = Date.now();
      log(`After ${Math.round(left.waitedMs / 1000)} s the live panel says: ${left.badge}`);
      // The app floors the age, and stops calling the Device Live only past the window.
      expect(
        left.ageMs,
        `the badge "${left.badge}" left Live before the Reading was ${PROOF_LIVE_WINDOW_MS / 1000} s old`
      ).toBeGreaterThanOrEqual(PROOF_LIVE_WINDOW_MS);
      expect(
        heardSince(left.ageMs, readAt, pushFrom),
        `the badge "${left.badge}" is about a Reading from before step 6, not step 6's`
      ).toBe(true);
    });

    await test.step('8. edits made through the API show on the open page without a reload (#760)', async () => {
      // A reload would drop this mark: each change must arrive as cook_changed.
      await page.evaluate(() => {
        Object.assign(window, { proofNoReload: true });
      });
      const field = (label: string) => page.locator(`dt:text-is("${label}") + dd`);
      const put = async (path: string, body: unknown) => {
        const response = await fetch(
          `${apiBaseUrl}/cooks/${encodeURIComponent(String(cookId))}/${path}`,
          {
            method: 'PUT',
            headers: { authorization: watch.bearer ?? '', 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }
        );
        expect(response.status, `PUT /cooks/{cookId}/${path}`).toBe(200);
      };

      // The values the page shows, in the device's unit (apps/web/src/live/format.ts).
      const unit = device?.configuration?.temperatureUnit;
      const spreadText = (fahrenheit: number) => {
        const celsius = unit === 'celsius';
        const value = Math.round((celsius ? (fahrenheit * 5) / 9 : fahrenheit) * 10) / 10;
        return `± ${value} ${celsius ? '°C' : '°F'}`;
      };

      // Step 5 started the cook at 225 °F: 240 is a change.
      await put('smoker-target', { smokerTarget: 240 });
      await expect(field('Smoker target'), 'the Smoker Target edit did not show').toHaveText(
        smokerText(240, unit),
        { timeout: PUSH_TIMEOUT_MS }
      );

      // A range the cook does not have already (it starts at the Owner's default).
      const range = (await field('Smoker range').textContent()) ?? '';
      const newRange = range.trim() === spreadText(17) ? 19 : 17;
      await put('smoker-range', { smokerRange: newRange });
      await expect(field('Smoker range'), 'the Smoker Range edit did not show').toHaveText(
        spreadText(newRange),
        { timeout: PUSH_TIMEOUT_MS }
      );

      const cutName = `Proof cut ${env.runId}`;
      await put('targets', {
        smokerTarget: 240,
        cuts: [
          {
            id: 'proof-cut',
            name: cutName,
            meatType: 'beef',
            foodPort: 1,
            milestones: [{ id: 'proof-pull', temperature: 203, action: 'Pull' }],
          },
        ],
      });
      await expect(
        page.getByRole('heading', { name: new RegExp(escapeRegExp(cutName)) }),
        'the Cuts edit did not show'
      ).toBeVisible({ timeout: PUSH_TIMEOUT_MS });

      expect(await page.evaluate(() => 'proofNoReload' in window), 'the page reloaded').toBe(true);
    });

    await test.step('9. the open page catches up after its connection drops and comes back (#878)', async () => {
      const unit = device?.configuration?.temperatureUnit;
      const frame = page.getByTestId('cook-chart').locator('.chart-frame');
      const badge = panel.getByTestId('live-badge');
      // Step 8 set the mark; a reload in this step would drop it too.
      await expect(
        frame,
        "before the drop, the chart does not draw step 6's Readings"
      ).toHaveAttribute('data-smoker-hi', String(displayTemperature(pushedSmokerF, unit)));
      // Read as text: a missing attribute must fail here, not pass as Number(null) = 0.
      const loBefore = await frame.getAttribute('data-smoker-lo');
      expect(loBefore, 'before the drop, the chart frame has no data-smoker-lo').not.toBeNull();
      expect(Number(loBefore), 'before the drop, the chart already reaches the dip').not.toBe(
        displayTemperature(DIP_SMOKER_F, unit)
      );

      const droppedAt = Date.now();
      // #894: step 4 waited past the claim's minute, so the dip is in a minute the chart shows.
      if (claimedAt === undefined) throw new Error('step 4 did not record when the claim answered');
      assertChartShows(claimedAt, droppedAt, 'the dip Readings');
      const sw = connection;
      if (sw === undefined) throw new Error('step 1 did not install the connection switch');
      const dropped = await sw.drop();
      expect(dropped, 'the page had no WebSocket open to drop').toBeGreaterThan(0);
      await expect(badge, 'the live panel did not say Reconnecting… after the drop').toHaveText(
        'Reconnecting…',
        { timeout: APP_TIMEOUT_MS }
      );
      log(`Dropped the page's connection (${dropped} WebSocket); the panel says Reconnecting…`);

      log(`Sending ${DIP_COUNT} readings as ${env.deviceId} with smoker ${DIP_SMOKER_F} °F`);
      const dip = await sendDip({
        bin: env.simdeviceBin,
        deviceId: env.deviceId,
        env: simEnv,
        fromMs: droppedAt,
        count: DIP_COUNT,
        timeoutMs: DIP_SEND_TIMEOUT_MS,
      });
      expect(dip.count, `simdevice did not report ${DIP_COUNT} sent readings`).toBe(DIP_COUNT);
      log(`Sent the dip: Readings stamped ${dip.firstTimestamp} to ${dip.lastTimestamp}`);

      const chartUrl = `${apiBaseUrl}/cooks/${encodeURIComponent(String(cookId))}/chart`;
      const stored = await waitForStoredDip({
        readChart: async () => {
          const response = await fetch(chartUrl, {
            headers: { authorization: watch.bearer ?? '' },
            // A hung read fails as one failed read, so the wait's 60 s cap holds.
            signal: AbortSignal.timeout(CHART_READ_TIMEOUT_MS),
          });
          if (!response.ok) return { status: response.status };
          const chart: StoredChart = await response.json();
          return { status: response.status, chart };
        },
        sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
        now: () => Date.now(),
      });
      log(`The stored chart held the dip after ${stored.waitedMs} ms (${stored.reads} reads)`);
      await expect(badge, 'the live panel came back while the connection was down').toHaveText(
        'Reconnecting…'
      );

      sw.restore();
      await expectLivePanelConnected(panel, RECONNECT_TIMEOUT_MS);
      await expect(
        frame,
        'after the reconnect, the chart does not draw the Readings stored while the page was down'
      ).toHaveAttribute('data-smoker-lo', String(displayTemperature(DIP_SMOKER_F, unit)));
      await expect(
        frame,
        "after the reconnect, the chart lost step 6's Readings before the dip"
      ).toHaveAttribute('data-smoker-hi', String(displayTemperature(pushedSmokerF, unit)));
      // data-smoker-lo above is the catch-up's proof. This one only adds that,
      // when the dip lands in a later minute than step 6, that minute is drawn.
      const lastT = Number(await frame.getAttribute('data-last-t'));
      expect(
        lastT,
        "after the reconnect, the chart does not reach the dip's minute"
      ).toBeGreaterThanOrEqual(minuteStart(droppedAt));
      log(`Back in ${Math.round((Date.now() - droppedAt) / 1000)} s, the chart draws the dip`);
      expect(await page.evaluate(() => 'proofNoReload' in window), 'the page reloaded').toBe(true);
    });

    await test.step('10. stop the cook', async () => {
      await stopThroughUi(page);
      cookStopped = true;
      await expect(panel, 'the live panel is still on screen after the stop').toHaveCount(0);
    });

    await test.step('11. the devices page says the Device state and its latest Reading age', async () => {
      // #297: a fresh GET /devices, which reads the device's IoT Hub twin and
      // its latest Reading. The device sent Readings in steps 6 and 9, so the row
      // must say Live, Online or Offline with a Reading since step 4 began,
      // not an earlier run's Reading, "no Readings yet" or "Status unknown"
      // (the twin could not be read). The page reads GET /devices once, so a
      // "Status unknown" from a twin read that hung is loaded again (#1085).
      await openDevicesPage(page);
      const status = row.getByTestId('device-connection');
      const { text, reloads } = await waitForDeviceRowState({
        readRow: async () => (await status.textContent({ timeout: 1_000 })) ?? '',
        reload: async () => {
          log(`${env.deviceId}'s row says Status unknown; loading the devices page again`);
          await page.reload();
        },
        sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
        now: () => Date.now(),
      }).catch((error: unknown) => {
        throw new Error(
          `${env.deviceId}: ${error instanceof Error ? error.message : String(error)}`
        );
      });
      const readAt = Date.now();
      log(`METRIC web-devices-status-unknown-reloads ${reloads}`);
      log(`The devices page says ${env.deviceId} is: ${text}`);
      const age = lastReadingAgeMs(text) as number;
      expect(
        heardSince(age, readAt, syncedFrom as number),
        `${env.deviceId}'s row says "${text}": that is before step 4's twin sync began ` +
          `(${new Date(syncedFrom as number).toISOString()}) less ` +
          `${LAST_HEARD_SKEW_MS / 60_000} min, so it is not this run's activity`
      ).toBe(true);
    });

    await test.step('12. release the device', async () => {
      await releaseThroughUi(page, row, apiBaseUrl, env.deviceId);
      claimed = false;
      log(`Released device ${env.deviceId}`);
    });

    await test.step('13. a request with no answer is sent once more, on a new connection (#1043)', async () => {
      const record = connections;
      if (record === undefined) throw new Error('step 1 did not install the connection record');
      const devicesUrl = `${apiBaseUrl}/devices`;
      const devicesPath = new URL(devicesUrl).pathname;
      // The page's next GET /devices is held: never answered, never sent on.
      const held: { route?: Route } = {};
      const hold = async (route: Route) => {
        if (held.route === undefined && route.request().method() === 'GET') {
          held.route = route;
          return;
        }
        await route.fallback();
      };
      const isDevices = (url: URL) => url.href === devicesUrl;
      await page.route(isDevices, hold);
      const before = record.responses;
      const retriesBefore = watch.retries;
      try {
        await page.reload();
        await expect
          .poll(() => held.route !== undefined, {
            message: `the reloaded devices page sent no GET /devices within ${APP_TIMEOUT_S} s`,
            timeout: APP_TIMEOUT_MS,
          })
          .toBe(true);
        log(`Holding the page's GET ${devicesPath}; it gets no answer`);
        await expect
          .poll(() => record.lastResend('GET', devicesPath, before)?.status, {
            message:
              `the app did not send GET ${devicesPath} once more and get 200 within ` +
              `${RESEND_TIMEOUT_MS / 1000} s of holding it`,
            timeout: RESEND_TIMEOUT_MS,
          })
          .toBe(200);
      } finally {
        await page.unroute(isDevices, hold);
        await held.route?.abort().catch(() => undefined);
        // Here, so a failed step 13 still keeps its own resend out of the METRIC.
        watch.forcedRetries = watch.retries - retriesBefore;
      }
      expect(
        watch.forcedRetries,
        'the app sent GET /devices once more without its warning line'
      ).toBeGreaterThan(0);
      const resend = record.lastResend('GET', devicesPath, before);
      log(
        `The resend answered ${resend?.status} on connection ${resend?.connectionId}; ` +
          `${record.responses} API responses on record`
      );
      expect(
        resend?.sharedWith,
        `the resend rode connection ${resend?.connectionId}, which other API responses used: ` +
          'it must go out on a new connection (credentials: include), so the API must allow credentials'
      ).toEqual([]);
      // The app took the answer: CORS let it through, so the page lists the devices.
      await expect(
        page.getByRole('table').or(page.getByText(/^You have no devices yet/)),
        'after the resend, the devices page did not list the devices'
      ).toBeVisible({ timeout: APP_TIMEOUT_MS });
    });
  } finally {
    sim?.kill();
    // #919: printed on every run, so a dropped request the proof rode out stays
    // seen; a METRIC line, so Deploy Dev App's run summary shows it too. Step
    // 13's resend is on purpose, so it is not counted.
    if (api) log(`METRIC web-requests-sent-again ${api.retries - api.forcedRetries}`);
    if (cookId && !cookStopped) {
      await test.step('14. cleanup: stop the cook through the API', async () => {
        await stopThroughApi(apiBaseUrl, cookId as string, api?.bearer);
      });
    }
    if (claimed) {
      await test.step('14. cleanup: release the device through the API', async () => {
        await releaseThroughApi(apiBaseUrl, env.deviceId, api?.bearer);
      });
    }
  }
});

/** Back to the devices page through the nav. */
async function openDevicesPage(page: Page) {
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Devices' })
    .click();
  await expect(page).toHaveURL(`${env.webBaseUrl}/`);
}

/**
 * Release the device on the devices page, with its confirm step: DELETE
 * /devices/{id} must answer 204 and the row leave the list.
 */
async function releaseThroughUi(page: Page, row: Locator, apiBaseUrl: string, deviceId: string) {
  await row.getByRole('button', { name: 'Release' }).click();
  const confirm = page.getByRole('group', { name: /^Confirm release of / });
  const url = `${apiBaseUrl}/devices/${encodeURIComponent(deviceId)}`;
  const answered = page
    .waitForResponse(r => r.request().method() === 'DELETE' && r.url() === url, {
      timeout: APP_TIMEOUT_MS,
    })
    .catch(() => {
      throw new Error(
        `DELETE /devices/${deviceId} (releasing it) did not answer within ${APP_TIMEOUT_S} s`
      );
    });
  await confirm.getByRole('button', { name: 'Yes, release' }).click();
  const status = (await answered).status();
  expect(status, `releasing ${deviceId} answered ${status}, expected 204`).toBe(204);
  await expect(row, `${deviceId} is still on the devices page after the release`).toHaveCount(0);
}

/**
 * Why a claim was refused, for the failure message. Every refusal is the same
 * 403, so ask DELETE /devices/{id}, which tells another user's device (403
 * DEVICE_NOT_OWNED) from one nobody holds (404). The device is not this
 * user's (it was not on their page), so the DELETE changes nothing. Only the
 * status and error code are used.
 */
async function whyRefused(
  apiBaseUrl: string,
  deviceId: string,
  bearer: string | undefined
): Promise<string> {
  const unsure = 'the code may not match, or the device may belong to another user';
  if (!bearer) return unsure;
  try {
    const response = await fetch(`${apiBaseUrl}/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE',
      headers: { authorization: bearer },
    });
    const body = (await response.json().catch(() => ({}))) as { error?: unknown };
    if (response.status === 403 && body.error === 'DEVICE_NOT_OWNED') {
      return (
        'it belongs to another user (DELETE /devices/{id} answers 403 DEVICE_NOT_OWNED). ' +
        'Release it as that user.'
      );
    }
    if (response.status === 404) {
      return 'nobody holds it (DELETE /devices/{id} answers 404), so the API refused the code itself';
    }
    return `${unsure} (DELETE /devices/{id} answered ${response.status})`;
  } catch (error) {
    return `${unsure} (DELETE /devices/{id} failed: ${(error as Error).name})`;
  }
}

/**
 * Release a device this run claimed and could not release on screen, with
 * the token the page itself sent. Only the status is logged. A device left
 * claimed is released by the next run's step 3 all the same.
 */
async function releaseThroughApi(apiBaseUrl: string, deviceId: string, bearer: string | undefined) {
  if (!apiBaseUrl || !bearer) {
    log(
      `Cleanup: device ${deviceId} may still be claimed; the page sent no token to release it with`
    );
    return;
  }
  try {
    const response = await fetch(`${apiBaseUrl}/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE',
      headers: { authorization: bearer },
    });
    log(`Cleanup: DELETE /devices/${deviceId} answered ${response.status}`);
  } catch (error) {
    log(`Cleanup: DELETE /devices/${deviceId} failed: ${(error as Error).name}`);
  }
}

/** Stop the cook on screen with its confirm step; it then shows completed. */
async function stopThroughUi(page: Page) {
  await page.getByRole('button', { name: 'Stop cook' }).click();
  await page
    .getByRole('group', { name: 'Confirm stop' })
    .getByRole('button', { name: 'Yes, stop cook' })
    .click();
  await expect(page.locator('dt:text-is("Status") + dd'), 'the cook did not complete').toHaveText(
    'completed'
  );
  await expect(page.getByRole('button', { name: 'Stop cook' })).toHaveCount(0);
}

/**
 * Stop a cook this run started and could not stop on screen, with the token
 * the page itself sent. Only the status is logged. A 409 means it had stopped.
 */
async function stopThroughApi(apiBaseUrl: string, cookId: string, bearer: string | undefined) {
  if (!apiBaseUrl || !bearer) {
    log(`Cleanup: cook ${cookId} may still be active; the page sent no token to stop it with`);
    return;
  }
  try {
    const response = await fetch(`${apiBaseUrl}/cooks/${encodeURIComponent(cookId)}/stop`, {
      method: 'POST',
      headers: { authorization: bearer },
    });
    log(`Cleanup: POST /cooks/${cookId}/stop answered ${response.status}`);
  } catch (error) {
    log(`Cleanup: POST /cooks/${cookId}/stop failed: ${(error as Error).name}`);
  }
}

function simError(exit: SimDeviceExit): Error {
  return new Error(describeExit(exit));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
