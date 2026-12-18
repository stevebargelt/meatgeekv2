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

test("edit a running Cook's targets and acknowledge its reached Milestone on the Cook page", async ({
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

  const smokerRange = page.locator('dt', { hasText: 'Smoker range' }).locator('+ dd');
  await expect(smokerRange).toHaveText('± 25 °F');

  // Edit targets (#1069): a new Smoker Target and range, the Cut renamed and its pull Milestone moved.
  const cuts = page.getByRole('region', { name: 'Cuts' });
  await page.getByRole('button', { name: 'Edit targets' }).click();
  const form = page.getByRole('form', { name: 'Edit targets' });
  await expect(form.getByLabel('Smoker target (°F)', { exact: true })).toHaveValue('250');
  await expect(form.getByLabel('Smoker range (± °F)')).toHaveValue('25');
  await form.getByLabel('Smoker target (°F)', { exact: true }).fill('260');
  await form.getByLabel('Smoker range (± °F)').fill('15');
  const cut = form.getByRole('group', { name: 'Cut 1' });
  await expect(cut.getByLabel('Name', { exact: true })).toHaveValue('Brisket flat');
  await cut.getByLabel('Name', { exact: true }).fill('Whole brisket');
  await cut.getByRole('group', { name: 'Milestone 2' }).getByLabel('Temperature (°F)').fill('205');
  await form.getByRole('button', { name: 'Save targets' }).click();

  const item = cuts.getByRole('listitem', { name: 'Food 1: Whole brisket' });
  await expect(item).toBeVisible();
  await expect(form).toHaveCount(0);
  await expect(smokerTarget).toHaveText('260 °F');
  await expect(smokerRange).toHaveText('± 15 °F');
  await expect(item.locator('.milestone')).toHaveText([
    /^165 °F · Wrap · smoker to 275 °F/,
    /^205 °F · Pull/,
  ]);
  expect(api.calls('PUT', `/cooks/${cookId}/targets`).map(r => r.body)).toEqual([
    {
      smokerTarget: 260,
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
  expect(api.calls('PUT', `/cooks/${cookId}/smoker-range`).map(r => r.body)).toEqual([
    { smokerRange: 15 },
  ]);

  // The wrap Milestone stayed reached: Acknowledge it, and its Smoker Target applies.
  await item.getByRole('button', { name: 'Acknowledge Wrap' }).click();
  await expect(item.locator('.milestone').first()).toContainText('Acknowledged');
  await expect(item.getByRole('button', { name: /^Acknowledge/ })).toHaveCount(0);
  await expect(smokerTarget).toHaveText('275 °F');
  expect(api.calls('POST', `/cooks/${cookId}/milestones/m-wrap/acknowledge`)).toHaveLength(1);

  // A stopped Cook's targets and Cuts are read-only.
  await page.getByRole('button', { name: 'Stop cook' }).click();
  await page.getByRole('button', { name: 'Yes, stop cook' }).click();
  await expect(page.locator('dt', { hasText: 'Status' }).locator('+ dd')).toHaveText('completed');
  await expect(cuts.getByRole('button')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Edit targets' })).toHaveCount(0);

  expect(api.unexpected).toEqual([]);
  expect(entra.unexpected).toEqual([]);
  expect(hub.unexpected).toEqual([]);
  expect(escaped).toEqual([]);
});
