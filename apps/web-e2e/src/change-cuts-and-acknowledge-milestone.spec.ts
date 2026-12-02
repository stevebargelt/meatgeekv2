import { expect, test } from '@playwright/test';
import { FakeApi, type Cut, type Device } from './fakes/api';
import { freezeClock, frozenIso } from './fakes/clock';
import { FakeEntra } from './fakes/entra';
import { FakeSignalRHub } from './fakes/signalr-hub';
import { TEST_CONFIG, TEST_USER } from './fakes/test-config';

const DEVICE: Device = {
  id: 'e2e-smoker-cuts',
  userId: `${TEST_CONFIG.tenantId}:${TEST_USER.oid}`,
  name: 'Garage Smoker',
  model: 'MeatGeek',
  isActive: true,
  connection: { state: 'disconnected', lastActivityAt: frozenIso(-3_600_000) },
  configuration: { temperatureUnit: 'fahrenheit', pollingInterval: 30 },
};

/** The started cook's Cuts as the API stored them: the wrap Milestone reached (#624). */
const CUTS: Cut[] = [
  {
    id: 'cut-flat',
    name: 'Brisket flat',
    meatType: 'beef',
    foodPort: 1,
    milestones: [
      {
        id: 'm-wrap',
        temperature: 165,
        action: 'Wrap',
        smokerTarget: 275,
        state: 'reached',
        reachedAt: frozenIso(-600_000),
      },
      { id: 'm-pull', temperature: 203, action: 'Pull', state: 'pending' },
    ],
  },
];

test("change a running Cook's Cut and acknowledge its reached Milestone on the Cook page", async ({
  page,
  baseURL,
}) => {
  const appOrigin = new URL(baseURL as string).origin;
  const escaped: string[] = [];
  const entra = new FakeEntra(TEST_CONFIG, TEST_USER);
  const hub = new FakeSignalRHub();
  const api = new FakeApi({
    apiBaseUrl: TEST_CONFIG.apiBaseUrl,
    device: DEVICE,
    negotiate: hub.connectionInfo,
    cuts: CUTS,
  });
  await page.route('**/*', route => {
    const url = route.request().url();
    if (new URL(url).origin === appOrigin) return route.continue();
    escaped.push(`${route.request().method()} ${url}`);
    return route.abort('blockedbyclient');
  });
  await page.route(`${appOrigin}/config.json`, route => route.fulfill({ json: TEST_CONFIG }));
  await freezeClock(page);
  await entra.install(page);
  await api.install(page);
  await hub.install(page);

  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('banner')).toContainText(TEST_USER.name);
  await page.getByRole('link', { name: 'Cooks', exact: true }).click();
  await page.getByRole('button', { name: 'Start a cook' }).click();
  const start = page.getByRole('form', { name: 'Start a cook' });
  await start.getByLabel('Name', { exact: true }).fill('Brisket day');
  await start.getByLabel('Smoker target (°F)').fill('250');
  await start.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Brisket day' })).toBeVisible();
  const cookId = decodeURIComponent(new URL(page.url()).pathname.split('/').pop() as string);
  const smokerTarget = page.locator('dt', { hasText: 'Smoker target' }).locator('+ dd');
  await expect(smokerTarget).toHaveText('250 °F');

  // Change cuts: rename the Cut and move its pull Milestone.
  const cuts = page.getByRole('region', { name: 'Cuts' });
  await cuts.getByRole('button', { name: 'Change cuts' }).click();
  const form = cuts.getByRole('form', { name: 'Change cuts' });
  const cut = form.getByRole('group', { name: 'Cut 1' });
  await expect(cut.getByLabel('Name', { exact: true })).toHaveValue('Brisket flat');
  await cut.getByLabel('Name', { exact: true }).fill('Whole brisket');
  await cut.getByRole('group', { name: 'Milestone 2' }).getByLabel('Temperature (°F)').fill('205');
  await form.getByRole('button', { name: 'Save cuts' }).click();

  const item = cuts.getByRole('listitem', { name: 'Food 1: Whole brisket' });
  await expect(item).toBeVisible();
  await expect(item.locator('.milestone')).toHaveText([
    /^165 °F · Wrap · smoker to 275 °F/,
    /^205 °F · Pull/,
  ]);
  expect(api.calls('PUT', `/cooks/${cookId}/targets`).map(r => r.body)).toEqual([
    {
      smokerTarget: 250,
      cuts: [
        {
          id: 'cut-flat',
          name: 'Whole brisket',
          meatType: 'beef',
          foodPort: 1,
          milestones: [
            { id: 'm-wrap', temperature: 165, action: 'Wrap', smokerTarget: 275 },
            { id: 'm-pull', temperature: 205, action: 'Pull' },
          ],
        },
      ],
    },
  ]);

  // The wrap Milestone stayed reached: Acknowledge it, and its Smoker Target applies.
  await item.getByRole('button', { name: 'Acknowledge Wrap' }).click();
  await expect(item.locator('.milestone').first()).toContainText('Acknowledged');
  await expect(item.getByRole('button', { name: /^Acknowledge/ })).toHaveCount(0);
  await expect(smokerTarget).toHaveText('275 °F');
  expect(api.calls('POST', `/cooks/${cookId}/milestones/m-wrap/acknowledge`)).toHaveLength(1);

  // A stopped Cook's Cuts are read-only.
  await page.getByRole('button', { name: 'Stop cook' }).click();
  await page.getByRole('button', { name: 'Yes, stop cook' }).click();
  await expect(page.locator('dt', { hasText: 'Status' }).locator('+ dd')).toHaveText('completed');
  await expect(cuts.getByRole('button')).toHaveCount(0);

  expect(api.unexpected).toEqual([]);
  expect(entra.unexpected).toEqual([]);
  expect(hub.unexpected).toEqual([]);
  expect(escaped).toEqual([]);
});
