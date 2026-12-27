// Starts a Cook on the Verification Device (scripts/device.sh) from the Cooks page's Start a
// cook form with one Cut on Food 1 (Brisket, beef, 12 lb) and two Milestones: 152 °F Spritz,
// and 165 °F Wrap with a Smoker Target of 275 °F. Checks the Cook page lists them as the
// Owner entered them (#623). Then the Device sends Readings (Food 1 starts at 150 °F, +0.5 °F a
// Reading) until Spritz is Reached, the Cook is stopped from the page with Spritz left
// unacknowledged, and the stopped Cook shows neither Edit targets nor Acknowledge (#624).
// Needs the Device claimed by this User with no Active Cook.
import { expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { verificationDevice } from '../scripts/device.mjs';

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
  // A missing binary would crash the run before its finally could stop the Cook.
  if (!existsSync(simdevice))
    throw new Error(
      `precondition unmet: ${simdevice} is not built (make -C apps/data-pusher build)`
    );
  const name = `verify start cut ${new Date().toISOString().slice(0, 19)}`;
  let cookId;
  let sender;
  try {
    // From the Cooks page, as the Owner check says (the other journeys start from Devices).
    await page.getByRole('link', { name: 'Cooks', exact: true }).click();
    await page.getByRole('button', { name: 'Start a cook' }).click();
    const form = page.getByRole('form', { name: 'Start a cook', exact: true });
    await form.getByLabel('Device').selectOption(DEVICE);
    await form.getByLabel('Name', { exact: true }).fill(name);
    await form.getByRole('button', { name: 'Add cut' }).click();
    const cut = form.getByRole('group', { name: 'Cut 1' });
    await cut.getByLabel('Name', { exact: true }).fill('Brisket');
    await cut.getByLabel('Kind of meat').fill('beef');
    await cut.getByLabel('Weight (lb)').fill('12');
    await expect(cut.getByLabel('Food Port')).toHaveValue('1');
    await cut.getByRole('button', { name: 'Add milestone' }).click();
    const first = cut.getByRole('group', { name: 'Milestone 1' });
    await first.getByLabel('Temperature (°F)').fill('152');
    await first.getByLabel('Action').fill('Spritz');
    await cut.getByRole('button', { name: 'Add milestone' }).click();
    const second = cut.getByRole('group', { name: 'Milestone 2' });
    await second.getByLabel('Temperature (°F)').fill('165');
    await second.getByLabel('Action').fill('Wrap');
    await second.getByLabel('Smoker target (°F)').fill('275');
    await shot('start-form');
    await form.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(page).toHaveURL(/\/cooks\/[0-9a-f-]{36}$/);
    cookId = page.url().split('/').pop();
    step(`started "${name}" ${cookId} from the Cooks page`);

    // 623.1: the Cook page lists the Cut and its Milestones as entered.
    await expect(page.getByRole('heading', { name })).toBeVisible();
    await expect(page.locator('dt:text-is("Status") + dd')).toHaveText('active');
    const cuts = page.getByRole('region', { name: 'Cuts' });
    for (const text of ['Food 1 · Brisket', 'beef · 12 lb', '165 °F · Wrap · smoker to 275 °F'])
      await expect(cuts).toContainText(text);
    await expect(cuts.locator('li.milestone')).toHaveCount(2);
    for (const m of await cuts.locator('li.milestone').all())
      await expect(m).toHaveAttribute('data-state', 'pending');
    await expect(page.getByRole('button', { name: 'Edit targets' })).toBeVisible();
    await shot('cook-page-cuts');
    const stored = (await api('GET', `/cooks/${cookId}`)).body.cuts?.[0];
    step(
      `623.1: the Cuts section lists "Food 1 · Brisket", "beef · 12 lb" and ` +
        `"165 °F · Wrap · smoker to 275 °F", both Milestones Pending; read-back ` +
        JSON.stringify({
          name: stored?.name,
          meatType: stored?.meatType,
          weight: stored?.weight,
          foodPort: stored?.foodPort,
          milestones: stored?.milestones?.map(m => [
            m.temperature,
            m.action,
            m.smokerTarget,
            m.state,
          ]),
        })
    );

    // Spritz (152 °F) is Reached by Food 1's Readings; Wrap (165 °F) stays Pending.
    const log = createWriteStream(resolve(evidenceDir, 'simdevice.log'));
    sender = spawn(simdevice, ['--twin', '--count', '10', '--interval', '2s'], {
      env: process.env,
    });
    sender.on('error', e => step(`simdevice: ${e.message}`));
    sender.stdout.pipe(log);
    sender.stderr.pipe(log);
    const spritz = cuts.locator('li.milestone').filter({ hasText: 'Spritz' });
    await expect(spritz).toHaveAttribute('data-state', 'reached', { timeout: 90_000 });
    await expect(cuts.getByRole('button', { name: 'Acknowledge Spritz' })).toBeVisible();
    await shot('spritz-reached');
    step('Spritz reads Reached with an Acknowledge button; left unacknowledged');

    // 624.4: stop it with Spritz unacknowledged; the stopped Cook is read-only.
    await page.getByRole('button', { name: 'Stop cook' }).click();
    await page
      .getByRole('group', { name: 'Confirm stop' })
      .getByRole('button', { name: 'Yes, stop cook' })
      .click();
    await expect(page.locator('dt:text-is("Status") + dd')).toHaveText('completed');
    await expect(page.locator('dt:text-is("Ended") + dd')).not.toBeEmpty();
    await expect(page.getByRole('button', { name: 'Stop cook' })).toHaveCount(0);
    const stoppedCookId = cookId;
    cookId = undefined;
    await expect(page.getByRole('button', { name: 'Edit targets' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Acknowledge/ })).toHaveCount(0);
    await shot('stopped-read-only');
    // And after a reload, from the stored Cook rather than the page's state.
    await page.reload();
    await expect(page.locator('dt:text-is("Status") + dd')).toHaveText('completed');
    await expect(cuts.locator('li.milestone')).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Edit targets' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Acknowledge/ })).toHaveCount(0);
    await shot('stopped-read-only-reloaded');
    step(
      `624.4: ${stoppedCookId} completed; neither Edit targets nor Acknowledge, before or after a reload`
    );
  } finally {
    sender?.kill();
    if (cookId) {
      const r = await api('POST', `/cooks/${cookId}/stop`);
      step(`cleanup: stopped ${cookId} through the API (status ${r.status})`);
    }
  }
}
