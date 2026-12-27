// Read-only: the Cooks list shows the signed-in User's Cooks, and a finished Cook's page
// opens from it. Safe on any account: it changes nothing.
import { expect } from '@playwright/test';

export default async function ({ page, shot, step, api }) {
  const { status, body } = await api('GET', '/cooks');
  if (status !== 200) throw new Error(`GET /cooks answered ${status}`);
  const finished = body.cooks.filter(c => c.status === 'completed');
  if (finished.length === 0)
    throw new Error(
      'precondition: this account has no completed Cook (see features/cook-history.md Gotchas)'
    );
  const newest = finished.sort((a, b) => b.startTime.localeCompare(a.startTime))[0];
  step(`API lists ${body.cooks.length} cooks; newest completed: "${newest.name}" ${newest.id}`);

  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Cooks', exact: true })
    .click();
  await expect(page).toHaveURL(/\/cooks$/);
  // By its id: names are not unique, and a name can be part of another Cook's name.
  const link = page
    .getByRole('table')
    .getByRole('link', { name: newest.name, exact: true })
    .and(page.locator(`[href="/cooks/${encodeURIComponent(newest.id)}"]`));
  await expect(link).toBeVisible();
  await shot('cooks-list');

  await link.click();
  await expect(page).toHaveURL(new RegExp(`/cooks/${newest.id}$`));
  await expect(page.getByRole('heading', { name: newest.name })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop cook' })).toHaveCount(0);
  step(`cook page ${newest.id} shows "${newest.name}" with no Stop cook button (completed)`);
  await shot('cook-detail');
}
