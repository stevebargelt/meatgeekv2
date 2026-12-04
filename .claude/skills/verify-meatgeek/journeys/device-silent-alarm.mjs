// Starts a Cook on the Verification Device (scripts/device.sh) from its Devices row, has the
// Device send one Reading and then go quiet, waits for the Device Silent Alarm, shows it on the
// Cook page, acknowledges it there, has the Device send again so the Alarm clears, and stops
// the Cook. Needs the Device claimed by this User with no Active Cook, and an API build that has
// the Device Silent timer (#756). Takes about 5 minutes: the Device must stop being Live (3
// reading intervals after its last Reading), then stay that way 2 minutes, and the timer runs
// every 30 s.
//
// No push announces an Alarm (cook_changed is for Milestones only), so the journey waits on the
// API and then reloads the page, the way a User would see it.
import { expect } from '@playwright/test';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { verificationDevice } from '../scripts/device.mjs';

const RAISE_CAP_MS = 7 * 60_000;
const CLEAR_CAP_MS = 90_000;

export default async function ({ page, shot, step, api, evidenceDir }) {
  const { id: DEVICE } = verificationDevice();
  const device = (await api('GET', '/devices')).body.devices.find(d => d.id === DEVICE);
  if (!device)
    throw new Error(
      `precondition unmet: ${DEVICE} is not claimed by this User (run journeys/claim-device.mjs)`
    );
  const active = (await api('GET', `/cooks?status=active&deviceId=${DEVICE}`)).body.cooks ?? [];
  if (active.some(c => c.deviceId === DEVICE))
    throw new Error(`precondition unmet: ${DEVICE} already has an Active Cook`);

  const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const simdevice = resolve(repo, 'apps/data-pusher/dist/simdevice');
  const sendOne = label => {
    const r = spawnSync(simdevice, ['--twin', '--count', '1', '--interval', '2s'], {
      env: process.env,
      encoding: 'utf8',
    });
    appendFileSync(resolve(evidenceDir, 'simdevice.log'), `--- ${label}\n${r.stdout}${r.stderr}`);
    if (r.status !== 0)
      throw new Error(`simdevice (${label}) exited ${r.status}; see simdevice.log`);
  };
  const silentAlarm = async id =>
    ((await api('GET', `/cooks/${id}`)).body.alarms ?? []).find(a => a.kind === 'deviceSilent');

  const name = `verify silent ${new Date().toISOString().slice(0, 19)}`;
  let cookId;
  try {
    const row = page.getByRole('row').filter({ hasText: device.name });
    await row.getByRole('button', { name: 'Start cook' }).click();
    const form = page.getByRole('form', { name: `Start a cook on ${device.name}` });
    await form.getByLabel('Name', { exact: true }).fill(name);
    await form.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(page).toHaveURL(/\/cooks\/[0-9a-f-]{36}$/);
    cookId = page.url().split('/').pop();
    step(`started "${name}" ${cookId}`);

    sendOne('one Reading, then silence');
    step('the Device sent one Reading for the Cook and went silent');
    await shot('cook-before-silence');

    await expect
      .poll(async () => (await silentAlarm(cookId))?.raisedAt ?? '', {
        timeout: RAISE_CAP_MS,
        intervals: [10_000],
        message: `no deviceSilent Alarm on GET /cooks/${cookId} within ${RAISE_CAP_MS / 60_000} min`,
      })
      .not.toBe('');
    const raised = await silentAlarm(cookId);
    step(`GET /cooks/${cookId}: deviceSilent Alarm raised at ${raised.raisedAt}`);

    await page.reload();
    const alarm = page
      .getByRole('alert', { name: 'Alarm' })
      .and(page.locator('[data-kind="deviceSilent"]'));
    await expect(alarm).toContainText('Device Silent: not Live for 2 minutes, since');
    await shot('alarm-shown');

    await alarm.getByRole('button', { name: 'Acknowledge' }).click();
    await expect(alarm).toContainText('Acknowledged');
    await shot('alarm-acknowledged');
    const acked = await silentAlarm(cookId);
    if (!acked.acknowledgedAt) throw new Error('GET /cooks: the Alarm has no acknowledgedAt');
    step(`read-back: Alarm acknowledged at ${acked.acknowledgedAt}`);

    sendOne('the Device is back');
    await expect
      .poll(async () => (await silentAlarm(cookId))?.clearedAt ?? '', {
        timeout: CLEAR_CAP_MS,
        intervals: [2_000],
        message: `the deviceSilent Alarm was not cleared within ${CLEAR_CAP_MS / 1000} s of a Reading`,
      })
      .not.toBe('');
    step(`read-back: Alarm cleared at ${(await silentAlarm(cookId)).clearedAt}`);
    await page.reload();
    await expect(page.locator('[data-kind="deviceSilent"]')).toHaveCount(0);
    await shot('alarm-cleared');

    await page.getByRole('button', { name: 'Stop cook' }).click();
    await page
      .getByRole('group', { name: 'Confirm stop' })
      .getByRole('button', { name: 'Yes, stop cook' })
      .click();
    await expect(page.locator('dt:text-is("Status") + dd')).toHaveText('completed');
    step(`stopped ${cookId}`);
    cookId = undefined;
  } finally {
    if (cookId) {
      const r = await api('POST', `/cooks/${cookId}/stop`);
      step(`cleanup: stopped ${cookId} through the API (status ${r.status})`);
    }
  }
}
