// Starts a Cook on the Verification Device (scripts/device.sh) with one Cut on Food 1 and a
// 140 °F Milestone, has the Device send Readings (its Food 1 starts at 150 °F), waits for the
// Milestone to read Reached on the Cook page, acknowledges it, changes the Smoker target, the
// Smoker range and the Cut's name with Edit targets (#1069), and stops the Cook. Needs the Device claimed by this User with no Active Cook.
import { expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { resolve } from 'node:path';
import { verificationDevice } from '../scripts/device.mjs';
import { stopCook } from '../scripts/cook.mjs';

const ACTION = 'Wrap';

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
  const stamp = new Date().toISOString().slice(0, 19);
  const name = `verify cuts ${stamp}`;
  const cutName = 'Brisket flat';
  let cookId;
  let sender;
  try {
    const row = page.getByRole('row').filter({ hasText: DEVICE });
    await row.getByRole('button', { name: 'Start cook' }).click();
    const form = page.getByRole('form', { name: `Start a cook on ${device.name}` });
    await form.getByLabel('Name', { exact: true }).fill(name);
    await form.getByLabel('Smoker target (°F)').fill('225');
    await form.getByRole('button', { name: 'Add cut' }).click();
    const cut = form.getByRole('group', { name: 'Cut 1' });
    await cut.getByLabel('Name', { exact: true }).fill(cutName);
    await cut.getByLabel('Kind of meat').fill('beef');
    await expect(cut.getByLabel('Food Port')).toHaveValue('1');
    await cut.getByRole('button', { name: 'Add milestone' }).click();
    const milestone = cut.getByRole('group', { name: 'Milestone 1' });
    await milestone.getByLabel('Temperature (°F)').fill('140');
    await milestone.getByLabel('Action').fill(ACTION);
    await shot('start-form-with-cut');
    await form.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(page).toHaveURL(/\/cooks\/[0-9a-f-]{36}$/);
    cookId = page.url().split('/').pop();
    step(`started "${name}" ${cookId} with Cut "${cutName}" on Food 1, Milestone 140 °F ${ACTION}`);

    const cuts = page.getByRole('region', { name: 'Cuts' });
    const item = cuts.locator('li.milestone');
    await expect(item).toHaveAttribute('data-state', 'pending');
    await shot('milestone-pending');

    // Two Readings in a row at or above 140 °F reach it (milestone-rule.ts); Food 1 sends 150+.
    const log = createWriteStream(resolve(evidenceDir, 'simdevice.log'));
    sender = spawn(simdevice, ['--twin', '--count', '20', '--interval', '2s', '--smoker', '226'], {
      env: process.env,
    });
    sender.stdout.pipe(log);
    sender.stderr.pipe(log);
    await expect(item).toHaveAttribute('data-state', 'reached', { timeout: 90_000 });
    await expect(item).toContainText('Reached');
    await shot('milestone-reached');
    step('the Milestone reads Reached on the Cook page');

    await cuts.getByRole('button', { name: `Acknowledge ${ACTION}` }).click();
    await expect(item).toHaveAttribute('data-state', 'acknowledged');
    await expect(item).toContainText('Acknowledged');
    await shot('milestone-acknowledged');
    const acked = (await api('GET', `/cooks/${cookId}`)).body;
    const m = acked.cuts?.[0]?.milestones?.[0];
    if (m?.state !== 'acknowledged' || !m.acknowledgedAt)
      throw new Error(`GET /cooks/${cookId}: Milestone ${JSON.stringify(m)}`);
    step(`read-back: Milestone acknowledged at ${m.acknowledgedAt}`);

    // Edit targets (#1069): a new Smoker target and Smoker range, and the Cut renamed, in one Save.
    await page.getByRole('button', { name: 'Edit targets' }).click();
    const edit = page.getByRole('form', { name: 'Edit targets' });
    const newName = `${cutName} ${stamp.slice(11)}`;
    // exact: a Milestone's optional Smoker target is labelled "Smoker target (°F) (optional)".
    await edit.getByLabel('Smoker target (°F)', { exact: true }).fill('240');
    await edit.getByLabel('Smoker range (± °F)', { exact: true }).fill('18');
    await edit
      .getByRole('group', { name: 'Cut 1' })
      .getByLabel('Name', { exact: true })
      .fill(newName);
    await shot('edit-targets-form');
    await edit.getByRole('button', { name: 'Save targets' }).click();
    await expect(edit).toHaveCount(0);
    await expect(cuts).toContainText(newName);
    await expect(page.locator('dt:text-is("Smoker target") + dd')).toHaveText('240 °F');
    await expect(page.locator('dt:text-is("Smoker range") + dd')).toHaveText('± 18 °F');
    await shot('targets-edited');
    const changed = (await api('GET', `/cooks/${cookId}`)).body;
    if (
      changed.cuts?.[0]?.name !== newName ||
      changed.smokerTarget !== 240 ||
      changed.smokerRange !== 18
    )
      throw new Error(
        `GET /cooks/${cookId}: ${JSON.stringify({
          name: changed.cuts?.[0]?.name,
          smokerTarget: changed.smokerTarget,
          smokerRange: changed.smokerRange,
        })}, expected "${newName}", 240, 18`
      );
    step(
      `Edit targets: Smoker target 240 °F, Smoker range ± 18 °F, Cut renamed "${newName}"; read-back agrees`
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
      await stopCook(api, cookId, step);
    }
  }
}
