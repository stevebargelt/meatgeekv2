// The Devices page and Start Cook read the Active Cooks the same way (#1051): with a Cook
// active on the Verification Device, its row shows "Cooking: <name>" (no "may be busy" note,
// since the list is complete), and the Cooks page's Start a cook does not offer it.
// Setup starts the Cook through the API; the journey always stops it.
// Needs the Verification Device (scripts/device.sh) claimed by this User with no Active Cook.
import { expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { verificationDevice } from '../scripts/device.mjs';
import { stopCook } from '../scripts/cook.mjs';

const INCOMPLETE = /more active cooks than MeatGeek reads at once/;

export default async function ({ page, shot, step, api }) {
  const { id: DEVICE } = verificationDevice();
  const devices = (await api('GET', '/devices')).body.devices;
  const device = devices.find(d => d.id === DEVICE);
  if (!device)
    throw new Error(
      `precondition unmet: ${DEVICE} is not claimed by this User (run journeys/claim-device.mjs)`
    );
  const active = (await api('GET', `/cooks?status=active&deviceId=${DEVICE}`)).body.cooks ?? [];
  if (active.length > 0)
    throw new Error(`precondition unmet: ${DEVICE} already has an Active Cook`);

  const name = `verify agree ${new Date().toISOString().slice(0, 19)}`;
  const cookId = randomUUID();
  const started = await api('POST', '/cooks', { id: cookId, deviceId: DEVICE, name });
  step(`setup: POST /cooks -> ${started.status} ${cookId}`);
  try {
    const list = await api('GET', '/cooks?status=active&limit=100');
    step(
      `GET /cooks?status=active&limit=100 -> hasMore ${list.body.hasMore}, ${list.body.cooks.length} cooks`
    );

    await page.reload();
    const row = page.getByRole('row').filter({ hasText: device.name });
    await expect(row.getByRole('link', { name: `Cooking: ${name}` })).toBeVisible();
    await expect(row.getByRole('button', { name: 'Start cook' })).toHaveCount(0);
    await expect(page.getByText(INCOMPLETE)).toHaveCount(0);
    step(
      `Devices page: ${device.name} row shows "Cooking: ${name}", no Start cook, no may-be-busy note`
    );
    await shot('devices-cooking');

    await page.getByRole('link', { name: 'Cooks', exact: true }).click();
    const start = page.getByRole('button', { name: 'Start a cook' });
    await expect(start).toBeVisible();
    const others = devices.filter(d => d.id !== DEVICE);
    if (others.length === 0) {
      await expect(page.getByText('Every Device has an Active Cook')).toBeVisible();
      await expect(start).toBeDisabled();
      step('Cooks page: Start a cook disabled, "Every Device has an Active Cook"');
    } else {
      await start.click();
      const options = await page
        .getByRole('form', { name: 'Start a cook' })
        .getByLabel('Device')
        .locator('option')
        .allTextContents();
      expect(options.some(o => o.startsWith(device.name))).toBe(false);
      step(`Cooks page: Start a cook offers ${JSON.stringify(options)}, not ${device.name}`);
    }
    await shot('start-cook-agrees');
  } finally {
    await stopCook(api, cookId, step);
  }
}
