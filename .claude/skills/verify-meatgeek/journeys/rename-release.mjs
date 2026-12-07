// Renames the Verification Device (scripts/device.sh) from its row on the Devices page and back,
// then releases it, and leaves it claimed again as it was found. Needs it claimed by this User
// with no Active Cook (features/devices.md). Never touches any other Device.
//
// The release is proven through the UI (confirm step, row gone, GET /devices). Putting the
// Device back is setup, not proof: the Device reads its twin for a new claim code and the
// journey claims it through the API, also when a step failed after the release.
import { expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { verificationDevice } from '../scripts/device.mjs';

export default async function ({ page, shot, step, api }) {
  const { id: DEVICE, stateDir } = verificationDevice();
  const listed = async () => (await api('GET', '/devices')).body.devices.find(d => d.id === DEVICE);
  const device = await listed();
  if (!device)
    throw new Error(`precondition unmet: ${DEVICE} is not claimed by this User (run claim-device)`);
  const active = (await api('GET', `/cooks?status=active&deviceId=${DEVICE}`)).body.cooks ?? [];
  if (active.some(c => c.deviceId === DEVICE))
    throw new Error(`precondition unmet: ${DEVICE} has an Active Cook; stop it first`);
  const original = device.name;
  const renamed = `${original} ${new Date().toISOString().slice(11, 19)}`;
  const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const simdevice = resolve(repo, 'apps/data-pusher/dist/simdevice');

  const rename = async (from, to) => {
    const row = page.getByRole('row').filter({ hasText: DEVICE });
    await row.getByRole('button', { name: 'Rename' }).click();
    const form = page.getByRole('form', { name: `Rename ${from}` });
    await form.getByLabel('New name').fill(to);
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(form).toHaveCount(0);
    await expect(page.getByRole('row').filter({ hasText: DEVICE })).toContainText(to);
    const stored = (await api('GET', `/devices/${DEVICE}`)).body;
    if (stored.name !== to)
      throw new Error(`GET /devices/${DEVICE}: name "${stored.name}", expected "${to}"`);
    step(`renamed "${from}" → "${to}"; GET /devices/${DEVICE} reads "${stored.name}"`);
  };

  // The Status cell: its wording, and that it says what GET /devices says (liveness, #744).
  const status = page.getByRole('row').filter({ hasText: DEVICE }).getByTestId('device-connection');
  await expect(status).toHaveText(
    /^(Live|Online|Offline) · (last Reading .+ ago|no Readings yet)$|^Status unknown( · last Reading .+ ago)?$/
  );
  const shown = (await status.textContent()).trim();
  const state = device.liveness?.state;
  const expected = state ? state[0].toUpperCase() + state.slice(1) : 'Status unknown';
  if (!shown.startsWith(expected))
    throw new Error(`Status cell reads "${shown}", but GET /devices says liveness ${state}`);
  step(`Status cell "${shown}" agrees with GET /devices (liveness ${state})`);
  await shot('status');

  await rename(original, renamed);
  await shot('renamed');
  await rename(renamed, original);

  let released = false;
  try {
    const row = page.getByRole('row').filter({ hasText: DEVICE });
    await row.getByRole('button', { name: 'Release' }).click();
    const confirm = page.getByRole('group', { name: `Confirm release of ${original}` });
    await expect(confirm).toContainText("You'll need a new code from the device");
    await shot('confirm-release');
    await confirm.getByRole('button', { name: 'Yes, release' }).click();
    released = true;
    await expect(page.getByRole('row').filter({ hasText: DEVICE })).toHaveCount(0);
    await shot('released');
    if (await listed()) throw new Error(`GET /devices still lists ${DEVICE} after the release`);
    step(`released: the row is gone and GET /devices no longer lists ${DEVICE}`);
  } finally {
    if (released || !(await listed())) {
      // The Device learns it was released from its twin and makes a new claim code.
      execFileSync(simdevice, ['--twin', '--count', '0'], { env: process.env, stdio: 'ignore' });
      const claim = JSON.parse(
        execFileSync(simdevice, ['claim-code', '--state-dir', stateDir], { encoding: 'utf8' })
      );
      if (claim.state !== 'unclaimed' || !claim.claimCode)
        throw new Error(
          `cleanup: ${DEVICE} reports ${claim.state} with no claim code after the release`
        );
      const r = await api('POST', '/devices/claim', {
        deviceId: DEVICE,
        claimCode: claim.claimCode,
        name: original,
      });
      step(`cleanup: claimed ${DEVICE} back as "${original}" through the API (status ${r.status})`);
      if (r.status >= 300) throw new Error(`cleanup: POST /devices/claim answered ${r.status}`);
    }
  }
}
