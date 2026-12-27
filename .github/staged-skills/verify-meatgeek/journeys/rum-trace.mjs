// The web app's telemetry (#433), from the browser's side; the matching Application Insights
// rows are read afterwards (features/observability.md). Records:
//   - the Devices page's GET /devices: its traceparent request header, no X-Request-ID request
//     header, and the x-request-id response header (433.18, 433.19);
//   - browser RUM's POSTs to <region>.in.applicationinsights.azure.com/v2/track and their
//     status, and any Content Security Policy console error (433.18);
//   - page views on Devices (the reload), then Cooks, in one session (433.20);
//   - a failed Claim's "Trace ID: <32 hex>" message (433.31);
//   - a Cook on the Verification Device with 6 Readings pushed to its open page: each new
//     Reading time shows without a reload, and RUM sends reading_to_screen_ms (433.32); then
//     stops it.
// Writes <evidence>/rum-trace/rum-trace.json with the ids to look up. Needs the Device claimed by this
// User with no Active Cook.
import { expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream, existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { verificationDevice } from '../scripts/device.mjs';

const TRACK = /^https:\/\/[a-z0-9-]+\.in\.applicationinsights\.azure\.com\/v2(\.1)?\/track/;
const READINGS = 6;

export default async function ({ page, shot, step, api, evidenceDir }) {
  const { id: DEVICE } = verificationDevice();
  const device = (await api('GET', '/devices')).body.devices.find(d => d.id === DEVICE);
  if (!device)
    throw new Error(`precondition unmet: ${DEVICE} is not claimed by this User (run claim-device)`);
  const active = (await api('GET', `/cooks?status=active&deviceId=${DEVICE}`)).body.cooks ?? [];
  if (active.some(c => c.deviceId === DEVICE))
    throw new Error(`precondition unmet: ${DEVICE} already has an Active Cook`);
  const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const simdevice = resolve(repo, 'apps/data-pusher/dist/simdevice');
  if (!existsSync(simdevice))
    throw new Error(
      `precondition unmet: ${simdevice} is not built (make -C apps/data-pusher build)`
    );
  const out = { startedAt: new Date().toISOString() };
  const tracks = [];
  const csp = [];
  page.on('console', m => {
    if (/Content Security Policy/i.test(m.text())) csp.push(m.text());
  });
  // reading_to_screen_ms values in RUM POSTs that answered 200: one telemetry item each.
  let metricsSent = 0;
  page.on('response', r => {
    if (!TRACK.test(r.url())) return;
    tracks.push({ method: r.request().method(), url: r.url(), status: r.status() });
    if (r.request().method() === 'POST' && r.status() === 200)
      metricsSent += ((r.request().postData() ?? '').match(/reading_to_screen_ms/g) ?? []).length;
  });

  // 433.18 / 433.19: reload the Devices page and catch its GET /devices.
  const devicesCall = page.waitForResponse(
    r => r.request().method() === 'GET' && new URL(r.url()).pathname.endsWith('/devices')
  );
  await page.reload();
  const devices = await devicesCall;
  const sent = await devices.request().allHeaders();
  const got = await devices.allHeaders();
  out.devices = {
    url: devices.url(),
    traceparent: sent['traceparent'],
    requestXRequestId: sent['x-request-id'] ?? null,
    responseXRequestId: got['x-request-id'] ?? null,
  };
  const tp = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(out.devices.traceparent ?? '');
  if (!tp) throw new Error(`GET /devices traceparent ${JSON.stringify(out.devices.traceparent)}`);
  if (out.devices.requestXRequestId) throw new Error('GET /devices sent an X-Request-ID header');
  if (out.devices.responseXRequestId !== tp[1])
    throw new Error(
      `GET /devices x-request-id ${out.devices.responseXRequestId} is not the trace id ${tp[1]}`
    );
  out.devicesTraceId = tp[1];
  step(
    `GET ${out.devices.url}: traceparent ${out.devices.traceparent}, no X-Request-ID request ` +
      `header, x-request-id response ${out.devices.responseXRequestId}`
  );

  // 433.20: Devices (the reload above), then Cooks, in this session. A click on Devices here
  // would record nothing: the page is already open.
  await page.getByRole('link', { name: 'Cooks', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Cooks', exact: true })).toBeVisible();
  step('page views: Devices (the reload), then Cooks');

  // 433.31: a failed Claim shows its trace id.
  await page.goto(new URL('/devices/claim', page.url()).href);
  await expect(page.getByRole('heading', { name: 'Claim a device' })).toBeVisible();
  await page.getByLabel('Device ID').fill('no-such-device');
  await page.getByLabel('Claim code').fill('AAAA-AAAA-AAAA');
  await page.getByLabel('Name', { exact: true }).fill('test');
  await page.getByRole('button', { name: 'Claim device' }).click();
  const traced = page.getByText(/Trace ID: [0-9a-f]{32}/);
  await expect(traced).toBeVisible({ timeout: 15_000 });
  const message = (await traced.textContent()) ?? '';
  out.claimMessage = message.trim();
  out.claimTraceId = /Trace ID: ([0-9a-f]{32})/.exec(message)[1];
  if (/Request ID:/.test(message)) throw new Error(`claim message says Request ID: ${message}`);
  await shot('claim-failed-trace-id');
  step(`failed Claim: "${out.claimMessage}"`);

  // 433.32: Readings pushed to an open Cook page.
  let cookId;
  let sender;
  try {
    await page.getByRole('link', { name: 'Devices', exact: true }).click();
    const row = page.getByRole('row').filter({ hasText: device.name });
    await row.getByRole('button', { name: 'Start cook' }).click();
    const form = page.getByRole('form', { name: `Start a cook on ${device.name}` });
    const name = `verify latency ${new Date().toISOString().slice(0, 19)}`;
    await form.getByLabel('Name', { exact: true }).fill(name);
    await form.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(page).toHaveURL(/\/cooks\/[0-9a-f-]{36}$/);
    cookId = page.url().split('/').pop();
    out.cookId = cookId;
    step(`started "${name}" ${cookId}`);
    const live = page.getByTestId('cook-live-panel');
    await expect(live).not.toHaveAttribute('data-state', 'connecting', { timeout: 30_000 });
    // Count Reading times, not the panel's text: its "… ago" age changes every second with no
    // new Reading. Only times from simdevice's start count: the panel also loads the Device's
    // earlier Reading, sometimes after it opens. The page reads the shown time back, in the
    // zone it was shown in.
    const time = page.getByTestId('live-reading-time');
    const readingAt = async () =>
      /^Reading at (.+?) \(/.exec((await time.textContent().catch(() => '')) ?? '')?.[1];
    const msOf = at => page.evaluate(s => Date.parse(s), at);
    const pushed = new Set();
    const log = createWriteStream(resolve(evidenceDir, 'simdevice.log'));
    const sentFrom = Date.now() - 1_000; // the page shows Reading times to the second
    sender = spawn(simdevice, ['--twin', '--count', String(READINGS), '--interval', '5s'], {
      env: process.env,
    });
    sender.on('error', e => step(`simdevice: ${e.message}`));
    sender.stdout.pipe(log);
    sender.stderr.pipe(log);
    await expect
      .poll(
        async () => {
          const at = await readingAt();
          if (at && !pushed.has(at)) {
            const ms = await msOf(at);
            if (Number.isNaN(ms)) throw new Error(`could not read the Reading time "${at}"`);
            if (ms >= sentFrom) pushed.add(at);
          }
          return pushed.size;
        },
        { timeout: 90_000, message: `${READINGS} new Reading times on the open Cook page` }
      )
      .toBeGreaterThanOrEqual(READINGS);
    out.pushedReadings = [...pushed];
    await shot('cook-readings');
    step(
      `${READINGS} Readings 5 s apart: the Live readings panel showed ${pushed.size} Reading ` +
        `times from after simdevice started, without a reload`
    );

    await page.getByRole('button', { name: 'Stop cook' }).click();
    await page
      .getByRole('group', { name: 'Confirm stop' })
      .getByRole('button', { name: 'Yes, stop cook' })
      .click();
    await expect(page.locator('dt:text-is("Status") + dd')).toHaveText('completed');
    step(`stopped ${cookId}`);
    cookId = undefined;
  } finally {
    sender?.kill();
    if (cookId) {
      const r = await api('POST', `/cooks/${cookId}/stop`);
      step(`cleanup: stopped ${cookId} through the API (status ${r.status})`);
    }
  }

  // The send half of 433.32. RUM sends in batches (the Application Insights SDK's default is
  // every 15 s): closing the page before the last one loses those values.
  await expect
    .poll(() => metricsSent, {
      timeout: 60_000,
      message: `RUM sends reading_to_screen_ms for all ${READINGS} Readings`,
    })
    .toBeGreaterThanOrEqual(READINGS);
  step(`RUM sent reading_to_screen_ms ${metricsSent} times, in POSTs that answered 200`);
  out.tracks = tracks;
  out.csp = csp;
  out.endedAt = new Date().toISOString();
  writeFileSync(resolve(evidenceDir, 'rum-trace.json'), JSON.stringify(out, null, 2) + '\n');
  const ok = tracks.filter(t => t.method === 'POST' && t.status === 200);
  step(
    `RUM: ${ok.length} POST …/v2/track answered 200 (of ${tracks.length}); CSP errors: ${csp.length}`
  );
  if (ok.length === 0)
    throw new Error(`no RUM POST to /v2/track answered 200: ${JSON.stringify(tracks)}`);
  if (csp.length) throw new Error(`Content Security Policy errors: ${csp.join(' | ')}`);
}
