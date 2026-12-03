// Claims the Verification Device into the signed-in User's account through the Claim page:
// a wrong code first (refused), then the Device's real code. Needs MEATGEEK_STATE_DIR and
// the device unclaimed (features/claim-device.md). The claim code is never logged or shot.
import { expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const DEVICE = 'meatgeek-dev-verify';
const NAME = 'Verify smoker';

export default async function ({ page, shot, step, api, base }) {
  const stateDir = process.env.MEATGEEK_STATE_DIR;
  if (!stateDir)
    throw new Error('precondition unmet: MEATGEEK_STATE_DIR is not set (features/README.md)');
  const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const simdevice = resolve(repo, 'apps/data-pusher/dist/simdevice');
  const claim = JSON.parse(
    execFileSync(simdevice, ['claim-code', '--state-dir', stateDir], { encoding: 'utf8' })
  );
  if (claim.state !== 'unclaimed' || !claim.claimCode) {
    throw new Error(
      `precondition unmet: ${DEVICE} is ${claim.state}; release it or run simdevice --twin --count 0`
    );
  }
  const before = await api('GET', '/devices');
  if (before.body.devices.some(d => d.id === DEVICE))
    throw new Error(`precondition unmet: ${DEVICE} is already in this account`);
  step(`${DEVICE} is unclaimed and has a code (expires ${claim.expiresAt})`);

  await page.goto(`${base}/devices/claim?deviceId=${DEVICE}`);
  const form = page.getByRole('form', { name: 'Claim a device' });
  await expect(form.getByLabel('Device ID')).toHaveValue(DEVICE);
  await form.getByLabel('Claim code').fill('0000-0000-0000');
  await form.getByLabel('Name', { exact: true }).fill(NAME);
  await form.getByRole('button', { name: 'Claim device' }).click();
  await expect(form.getByRole('alert')).toContainText("That code doesn't match this device");
  await shot('claim-wrong-code');
  const afterWrong = await api('GET', '/devices');
  if (afterWrong.body.devices.some(d => d.id === DEVICE))
    throw new Error('a wrong code claimed the device');
  step('wrong code refused; device not in the account');

  // The real code: typed, submitted, and no shot until the form is gone.
  await form.getByLabel('Claim code').fill('');
  await form.getByLabel('Claim code').pressSequentially(claim.claimCode);
  await form.getByRole('button', { name: 'Claim device' }).click();
  await expect(page).toHaveURL(/\/$/);
  const row = page.getByRole('row').filter({ hasText: NAME });
  await expect(row).toContainText(DEVICE);
  await shot('claimed');

  const after = await api('GET', '/devices');
  const device = after.body.devices.find(d => d.id === DEVICE);
  if (!device || device.name !== NAME)
    throw new Error(`GET /devices does not list ${DEVICE} as "${NAME}"`);
  step(`claimed: GET /devices lists ${DEVICE} as "${device.name}"`);
}
