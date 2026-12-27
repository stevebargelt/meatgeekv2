// Starts a Cook on the Verification Device (scripts/device.sh) from its Devices row and keeps
// its Cook page open, never reloading it, while:
//   1. the Device sends 2 minutes of Readings: the page reads the Cook no extra time, since
//      nothing the Owner sees changed (#760: no cook_changed for ordinary Readings);
//   2. the Device goes quiet: the Device Silent Alarm appears on the page by itself (#760:
//      the Device Silent timer announces it with cook_changed);
//   3. the Alarm is acknowledged through the API, as another phone or page would: the page
//      shows it Acknowledged (#760: acknowledgeAlarm announces);
//   4. the Device sends again: the Alarm clears from the page (the Readings handler announces).
// Then it stops the Cook. Needs the Device claimed by this User with no Active Cook, and an API
// build with #785 (Deploy Dev App after 8660428d): #760 announces the Alarm, and #785 keeps
// ordinary Readings quiet (phase 1 fails before it). Takes about 7 minutes: 2 minutes of
// Readings, then the Device must stop being Live (3 reading intervals after its last Reading),
// stay that way 2 minutes, and the timer runs every 30 s.
//
// The page is never reloaded and never navigates after the Cook starts: a reload would hide a
// missing announcement. The journey counts the page's own GET /cooks/{id} reads per phase
// (steps.log) and fails on any main-frame navigation.
import { expect } from '@playwright/test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, createWriteStream } from 'node:fs';
import { resolve } from 'node:path';
import { verificationDevice } from '../scripts/device.mjs';
import { stopCook } from '../scripts/cook.mjs';

const READINGS = 60; // 2 minutes at 2 s
const RAISE_CAP_MS = 7 * 60_000;
const SHOW_CAP_MS = 60_000;
const CLEAR_CAP_MS = 90_000;
// The catch-up read waits on /negotiate and the SignalR connect, which a cold dev Function can
// hold well past Playwright's default 5 s.
const CONNECT_CAP_MS = 60_000;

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
  const simLog = resolve(evidenceDir, 'simdevice.log');
  const sendOne = label => {
    const r = spawnSync(simdevice, ['--twin', '--count', '1', '--interval', '2s'], {
      env: process.env,
      encoding: 'utf8',
    });
    appendFileSync(simLog, `--- ${label}\n${r.stdout}${r.stderr}`);
    if (r.status !== 0)
      throw new Error(`simdevice (${label}) exited ${r.status}; see simdevice.log`);
  };
  const sendFor = (count, label) =>
    new Promise((done, fail) => {
      appendFileSync(simLog, `--- ${label}\n`);
      const out = createWriteStream(simLog, { flags: 'a' });
      const child = spawn(simdevice, ['--twin', '--count', String(count), '--interval', '2s'], {
        env: process.env,
      });
      // One file, two pipes: neither may end it, or the other's late chunk is a write after end.
      child.stdout.pipe(out, { end: false });
      child.stderr.pipe(out, { end: false });
      out.on('error', fail);
      child.on('error', fail);
      child.on('close', code =>
        out.end(() =>
          code === 0 ? done() : fail(new Error(`simdevice (${label}) exited ${code}`))
        )
      );
    });
  const silentAlarm = async id =>
    ((await api('GET', `/cooks/${id}`)).body.alarms ?? []).find(a => a.kind === 'deviceSilent');

  const name = `verify silent ${new Date().toISOString().slice(0, 19)}`;
  let cookId;
  try {
    // Every GET /cooks/<id> from the Start click on, so the opening read and the first
    // connect's catch-up read (#872) are counted before phase 1 begins.
    const cookReadPaths = [];
    page.on('request', r => {
      const path = new URL(r.url()).pathname;
      if (r.method() === 'GET' && /\/cooks\/[0-9a-f-]{36}$/.test(path)) cookReadPaths.push(path);
    });
    const cookReads = () => cookReadPaths.filter(p => p.endsWith(`/cooks/${cookId}`)).length;
    const row = page.getByRole('row').filter({ hasText: device.name });
    await row.getByRole('button', { name: 'Start cook' }).click();
    const form = page.getByRole('form', { name: `Start a cook on ${device.name}` });
    await form.getByLabel('Name', { exact: true }).fill(name);
    await form.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(page).toHaveURL(/\/cooks\/[0-9a-f-]{36}$/);
    cookId = page.url().split('/').pop();
    step(`started "${name}" ${cookId}`);
    await expect(page.locator('dt:text-is("Status") + dd')).toHaveText('active');

    // From here the page must update itself: no reload, no navigation.
    let navigations = 0;
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) navigations += 1;
    });
    // The page reads the Cook on opening and again once its connection is up (#872's catch-up,
    // the first connect included). Phase 1 counts from after that second read, or it would
    // count the catch-up as an announcement whenever the connection comes up late.
    await expect
      .poll(cookReads, {
        message: 'the opening read and the first connect catch-up read',
        timeout: CONNECT_CAP_MS,
      })
      .toBeGreaterThanOrEqual(2);
    await expect(page.getByTestId('cook-live-panel')).not.toHaveAttribute(
      'data-state',
      /^(connecting|reconnecting)$/,
      { timeout: CONNECT_CAP_MS }
    );
    const readsSince = start => cookReads() - start;
    const noNavigation = where => {
      if (navigations > 0)
        throw new Error(`the Cook page navigated or reloaded (${navigations}) ${where}`);
    };

    // 1. Ordinary Readings: nothing the Owner sees changes, so nothing is announced.
    let mark = cookReads();
    await sendFor(READINGS, `${READINGS} Readings, 2 s apart`);
    const ordinary = readsSince(mark);
    step(`phase 1: ${READINGS} Readings sent; the page read the Cook ${ordinary} time(s)`);
    if (ordinary !== 0)
      throw new Error(
        `the page read GET /cooks/${cookId} ${ordinary} time(s) during ordinary Readings: ` +
          'something announced a change the Owner does not see'
      );
    await shot('cook-before-silence');

    // 2. Silence: the Device Silent Alarm appears without a reload.
    mark = cookReads();
    const alarm = page
      .getByRole('alert', { name: 'Alarm' })
      .and(page.locator('[data-kind="deviceSilent"]'));
    await expect(alarm).toContainText('Device Silent: not Live for 2 minutes, since', {
      timeout: RAISE_CAP_MS,
    });
    noNavigation('before the Alarm showed');
    const raised = await silentAlarm(cookId);
    if (!raised)
      throw new Error(`GET /cooks/${cookId}: no deviceSilent Alarm, yet the page shows one`);
    step(
      `phase 2: the Alarm showed without a reload (raised ${raised.raisedAt}); ` +
        `the page read the Cook ${readsSince(mark)} time(s) on cook_changed`
    );
    await shot('alarm-shown');

    // 3. Acknowledged elsewhere (the API, as another phone or page): the page follows.
    mark = cookReads();
    const ack = await api(
      'POST',
      `/cooks/${cookId}/alarms/${encodeURIComponent(raised.id)}/acknowledge`
    );
    if (ack.status !== 200) throw new Error(`acknowledge answered ${ack.status}`);
    step(`acknowledged ${raised.id} through the API`);
    await expect(alarm).toContainText('Acknowledged', { timeout: SHOW_CAP_MS });
    noNavigation('before the acknowledgement showed');
    step(`phase 3: the page shows it Acknowledged; ${readsSince(mark)} Cook read(s)`);
    await shot('alarm-acknowledged');

    // 4. The Device is back: the Alarm clears from the page.
    mark = cookReads();
    sendOne('the Device is back');
    await expect(page.locator('[data-kind="deviceSilent"]')).toHaveCount(0, {
      timeout: CLEAR_CAP_MS,
    });
    noNavigation('before the Alarm cleared');
    const cleared = await silentAlarm(cookId);
    if (!cleared?.clearedAt)
      throw new Error(`GET /cooks/${cookId}: the page hides the Alarm, but it has no clearedAt`);
    step(
      `phase 4: the Alarm cleared from the page (clearedAt ${cleared.clearedAt}); ` +
        `${readsSince(mark)} Cook read(s)`
    );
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
      await stopCook(api, cookId, step);
    }
  }
}
