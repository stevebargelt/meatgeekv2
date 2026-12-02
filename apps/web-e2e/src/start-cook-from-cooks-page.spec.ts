import { expect, test } from '@playwright/test';
import { FakeApi, type Device } from './fakes/api';
import { freezeClock, frozenIso } from './fakes/clock';
import { FakeEntra } from './fakes/entra';
import { FakeSignalRHub } from './fakes/signalr-hub';
import { TEST_CONFIG, TEST_USER } from './fakes/test-config';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The Owner's one device, Offline: a cook can still start on it (#573). */
const DEVICE: Device = {
  id: 'e2e-smoker-cooks',
  userId: `${TEST_CONFIG.tenantId}:${TEST_USER.oid}`,
  name: 'Garage Smoker',
  model: 'MeatGeek',
  isActive: true,
  connection: { state: 'disconnected', lastActivityAt: frozenIso(-3_600_000) },
  configuration: { temperatureUnit: 'fahrenheit', pollingInterval: 30 },
};

test('start a cook from the Cooks page on the one free device, then the button says every device is busy', async ({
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
  await expect(page).toHaveURL(/\/cooks$/);

  await page.getByRole('button', { name: 'Start a cook' }).click();
  const form = page.getByRole('form', { name: 'Start a cook' });
  // The one free device is preselected, and marked Offline.
  await expect(form.getByLabel('Device')).toHaveValue(DEVICE.id);
  await expect(form.getByLabel('Device').getByRole('option')).toHaveText([
    `${DEVICE.name} (Offline)`,
  ]);
  await form.getByLabel('Name', { exact: true }).fill('Pork shoulder');
  await form.getByLabel('Smoker target (°F)').fill('250');
  await form.getByRole('button', { name: 'Start', exact: true }).click();

  await expect(page).toHaveURL(/\/cooks\/[^/]+$/);
  const cookId = decodeURIComponent(new URL(page.url()).pathname.split('/').pop() as string);
  expect(cookId).toMatch(UUID);
  await expect(page.getByRole('heading', { name: 'Pork shoulder' })).toBeVisible();
  expect(api.calls('POST', '/cooks').map(r => r.body)).toEqual([
    { id: cookId, deviceId: DEVICE.id, name: 'Pork shoulder', smokerTarget: 250 },
  ]);

  // Back on the Cooks page: the only device is cooking, so the button is disabled and says why.
  await page.getByRole('link', { name: 'Cooks', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Pork shoulder' })).toBeVisible();
  const start = page.getByRole('button', { name: 'Start a cook' });
  await expect(start).toBeDisabled();
  await expect(start).toHaveAttribute('title', 'Every Device has an Active Cook');
  await expect(page.getByText('Every Device has an Active Cook')).toBeVisible();

  expect(api.unexpected).toEqual([]);
  expect(entra.unexpected).toEqual([]);
  expect(hub.unexpected).toEqual([]);
  expect(escaped).toEqual([]);
});
