import { expect, test } from '@playwright/test';
import { BUCKET_SECONDS, CHART_BUCKETS, FakeApi, type Device } from './fakes/api';
import { freezeClock } from './fakes/clock';
import { FakeEntra } from './fakes/entra';
import { FakeSignalRHub } from './fakes/signalr-hub';
import { TEST_CONFIG, TEST_USER } from './fakes/test-config';

const DEVICE: Device = {
  id: 'e2e-smoker-reconnect',
  userId: `${TEST_CONFIG.tenantId}:${TEST_USER.oid}`,
  name: 'Lid Smoker',
  model: 'MeatGeek V1',
  isActive: true,
  configuration: { temperatureUnit: 'fahrenheit', pollingInterval: 30 },
};

/**
 * #872: an open Cook page catches up after its connection drops and comes
 * back, so the chart has what the API stored while the page was away, with no
 * reload. The fake hub drops the socket; the app's real SignalR client
 * reconnects on its own.
 */
test('an open Cook page draws the Readings stored while its connection was down', async ({
  page,
  baseURL,
}) => {
  if (baseURL === undefined) throw new Error('Playwright has no baseURL');
  const appOrigin = new URL(baseURL).origin;
  const hub = new FakeSignalRHub();
  const api = new FakeApi({
    apiBaseUrl: TEST_CONFIG.apiBaseUrl,
    device: DEVICE,
    negotiate: hub.connectionInfo,
  });
  await page.route('**/*', route =>
    new URL(route.request().url()).origin === appOrigin
      ? route.continue()
      : route.abort('blockedbyclient')
  );
  await page.route(`${appOrigin}/config.json`, route => route.fulfill({ json: TEST_CONFIG }));
  await freezeClock(page);
  await new FakeEntra(TEST_CONFIG, TEST_USER).install(page);
  await api.install(page);
  await hub.install(page);

  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('banner')).toContainText(TEST_USER.name);
  const row = page.getByRole('row').filter({ hasText: DEVICE.name });
  await row.getByRole('button', { name: 'Start cook' }).click();
  const form = page.getByRole('form', { name: `Start a cook on ${DEVICE.name}` });
  await form.getByLabel('Name', { exact: true }).fill('reconnect web');
  await form.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page).toHaveURL(/\/cooks\/[^/]+$/);
  const cookId = decodeURIComponent(new URL(page.url()).pathname.split('/').pop() ?? '');
  const cook = api.cooks.get(cookId);
  if (cook === undefined) throw new Error(`The fake API stored no cook ${cookId}`);
  const chartPath = `/cooks/${cookId}/chart`;

  // Opened: the chart read on opening and again on the first connect.
  const chart = page.getByTestId('cook-chart');
  const frame = chart.locator('.chart-frame');
  await expect(frame).toHaveAttribute('data-rows', String(CHART_BUCKETS));
  await expect.poll(() => hub.connectedCount).toBe(1);
  await expect.poll(() => api.calls('GET', chartPath).length).toBe(2);
  const startMs = Date.parse(cook.startTime);

  // The page goes away; meanwhile the API stores one more minute.
  api.bucketsStoredSince = 1;
  await hub.drop();
  expect(hub.connectedCount).toBe(0);

  // The client reconnects by itself and the page reads the chart again.
  await expect.poll(() => hub.connectedCount).toBe(1);
  await expect(frame).toHaveAttribute('data-rows', String(CHART_BUCKETS + 1));
  await expect(frame).toHaveAttribute(
    'data-last-t',
    String(startMs + CHART_BUCKETS * BUCKET_SECONDS * 1000)
  );
  expect(api.calls('GET', chartPath)).toHaveLength(3);
  expect(api.unexpected).toEqual([]);
  expect(hub.unexpected).toEqual([]);
});
