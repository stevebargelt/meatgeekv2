// #956: the live panel leaves Live when the Readings stop. Starts a Cook on the Verification
// Device from its row on the Devices page, has the Device send a few Readings, waits for the
// panel to say Live, then for it to say Online or Offline with the last Reading's age once the
// Live window (the contract's LiveWindowIntervals × the reading interval) has passed. Stops the
// Cook. The badge and data-state come from apps/web/src/live/live-panel-model.ts.
// Needs the Verification Device (scripts/device.sh) claimed by this User with no Active Cook.
// Never runs against any other Device.
import { expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { resolve } from 'node:path';
import { verificationDevice } from '../scripts/device.mjs';
import { stopCook } from '../scripts/cook.mjs';

export default async function ({ page, shot, step, api, evidenceDir }) {
  const { id: DEVICE } = verificationDevice();
  const devices = (await api('GET', '/devices')).body.devices;
  const device = devices.find(d => d.id === DEVICE);
  if (!device)
    throw new Error(
      `precondition unmet: ${DEVICE} is not claimed by this User (run journeys/claim-device.mjs)`
    );
  const active = (await api('GET', `/cooks?status=active&deviceId=${DEVICE}`)).body.cooks ?? [];
  if (active.some(c => c.deviceId === DEVICE))
    throw new Error(`precondition unmet: ${DEVICE} already has an Active Cook`);

  const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const simdevice = resolve(repo, 'apps/data-pusher/dist/simdevice');
  const name = `verify ${new Date().toISOString().slice(0, 19)}`;
  let cookId;
  let sender;
  try {
    const row = page.getByRole('row').filter({ hasText: device.name });
    await row.getByRole('button', { name: 'Start cook' }).click();
    const form = page.getByRole('form', { name: `Start a cook on ${device.name}` });
    await form.getByLabel('Name', { exact: true }).fill(name);
    await form.getByLabel('Smoker target (°F)').fill('225');
    await shot('start-form');
    await form.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(page).toHaveURL(/\/cooks\/[0-9a-f-]{36}$/);
    cookId = page.url().split('/').pop();
    await expect(page.getByRole('heading', { name })).toBeVisible();
    step(`started "${name}" ${cookId}`);
    await shot('started');

    // The Device reads its twin (it should now name this Cook), then sends Readings for it.
    const log = createWriteStream(resolve(evidenceDir, 'simdevice.log'));
    sender = spawn(simdevice, ['--twin', '--count', '5', '--interval', '2s', '--smoker', '231'], {
      env: process.env,
    });
    sender.stdout.pipe(log);
    sender.stderr.pipe(log);
    const panel = page.getByTestId('cook-live-panel');
    const badge = page.getByTestId('live-badge');
    await expect(panel).toHaveAttribute('data-state', 'live', { timeout: 60_000 });
    await expect(panel.locator('[data-channel="smoker"] dd')).toContainText('231', {
      timeout: 60_000,
    });
    step(`live panel: data-state live, badge "${await badge.textContent()}"`);
    await shot('live');

    // The Readings stop; after the Live window the panel reads the Device and says what IoT
    // Hub reports, with the last Reading's age.
    await new Promise(done => (sender.exitCode !== null ? done() : sender.once('exit', done)));
    const interval = device.configuration?.pollingInterval ?? 30;
    step(`simdevice stopped sending; reading interval ${interval} s`);
    await expect(panel).toHaveAttribute('data-state', /^(online|offline)$/, {
      timeout: (3 * interval + 60) * 1000,
    });
    await expect(badge).toHaveText(/^(Online|Offline) · last Reading .+ ago$/);
    step(
      `left Live: data-state ${await panel.getAttribute('data-state')}, badge "${await badge.textContent()}"`
    );
    await shot('left-live');
    const liveness = (await api('GET', `/devices/${DEVICE}`)).body.liveness;
    step(`read-back: GET /devices/${DEVICE} liveness ${JSON.stringify(liveness)}`);

    await page.getByRole('button', { name: 'Stop cook' }).click();
    await page
      .getByRole('group', { name: 'Confirm stop' })
      .getByRole('button', { name: 'Yes, stop cook' })
      .click();
    await expect(page.locator('dt:text-is("Status") + dd')).toHaveText('completed');
    await expect(page.getByRole('button', { name: 'Stop cook' })).toHaveCount(0);
    await shot('stopped');

    const stored = (await api('GET', `/cooks/${cookId}`)).body;
    if (stored.status !== 'completed' || !stored.endTime)
      throw new Error(`GET /cooks/${cookId}: status ${stored.status}, endTime ${stored.endTime}`);
    step(`read-back: ${cookId} status completed, endTime ${stored.endTime}`);
    cookId = undefined;
  } finally {
    sender?.kill();
    if (cookId) {
      await stopCook(api, cookId, step);
    }
  }
}
