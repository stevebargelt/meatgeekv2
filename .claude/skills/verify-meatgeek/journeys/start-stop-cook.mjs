// Starts a Cook on the Verification Device from its row on the Devices page, has the Device
// send Readings for it, watches them arrive in the live panel, then stops the Cook.
// Needs the simdevice env (features/README.md) and meatgeek-dev-verify claimed by this User
// with no Active Cook. Never runs against any other Device.
import { expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { resolve } from 'node:path';

const DEVICE = 'meatgeek-dev-verify';

export default async function ({ page, shot, step, api, evidenceDir }) {
  for (const v of ['MEATGEEK_DEVICE_ID', 'MEATGEEK_STATE_DIR', 'MEATGEEK_DPS_ID_SCOPE']) {
    if (!process.env[v])
      throw new Error(`precondition unmet: ${v} is not set (features/README.md)`);
  }
  if (process.env.MEATGEEK_DEVICE_ID !== DEVICE)
    throw new Error(`MEATGEEK_DEVICE_ID must be ${DEVICE}`);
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
    sender = spawn(simdevice, ['--twin', '--count', '15', '--interval', '2s', '--smoker', '231'], {
      env: process.env,
    });
    sender.stdout.pipe(log);
    sender.stderr.pipe(log);
    const panel = page.getByTestId('cook-live-panel');
    await expect(panel).toHaveAttribute('data-state', 'live', { timeout: 60_000 });
    await expect(panel.locator('[data-channel="smoker"] dd')).toContainText('231', {
      timeout: 60_000,
    });
    step("live panel shows the Device's Reading: smoker 231");
    await shot('live');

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
      const r = await api('POST', `/cooks/${cookId}/stop`);
      step(`cleanup: stopped ${cookId} through the API (status ${r.status})`);
    }
  }
}
