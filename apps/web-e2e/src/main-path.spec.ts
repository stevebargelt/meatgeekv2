import { expect, test, type Page } from '@playwright/test';
import {
  BUCKET_SECONDS,
  CHART_BUCKETS,
  FakeApi,
  type Cut,
  type Device,
  type SmokerTargetChange,
} from './fakes/api';
import { freezeClock, frozenIso } from './fakes/clock';
import { FakeEntra } from './fakes/entra';
import { FakeSignalRHub } from './fakes/signalr-hub';
import { TEST_CONFIG, TEST_USER } from './fakes/test-config';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const DEVICE: Device = {
  id: 'e2e-smoker-1',
  userId: `${TEST_CONFIG.tenantId}:${TEST_USER.oid}`,
  name: 'Backyard Smoker',
  model: 'MeatGeek',
  location: 'Patio',
  isActive: true,
  // The fake API lists it as the real one does: connected to IoT Hub (HAR-143)
  // and Live (#297), its latest Reading 12 s before the frozen now.
  connection: { state: 'connected', lastActivityAt: frozenIso(-12_000) },
  liveness: { state: 'live', latestReadingAt: frozenIso(-12_000) },
  configuration: { temperatureUnit: 'fahrenheit', pollingInterval: 30 },
};

/**
 * Every request leaves the browser through a fake. This route is registered
 * first, so it only sees what no fake claimed (Playwright tries the newest
 * route first): the app's own origin goes to `vite preview`; anything else is
 * aborted and recorded.
 */
async function blockTheInternet(page: Page, appOrigin: string, escaped: string[]) {
  await page.route('**/*', route => {
    const url = route.request().url();
    if (new URL(url).origin === appOrigin) return route.continue();
    escaped.push(`${route.request().method()} ${url}`);
    return route.abort('blockedbyclient');
  });
}

/**
 * The Cuts the started cook carries (#358): the web's start form sends none
 * yet, so the fake stores these, one Milestone in each state.
 */
const CUTS: Cut[] = [
  {
    id: 'cut-flat',
    name: 'Brisket flat',
    meatType: 'brisket',
    foodPort: 1,
    milestones: [
      {
        id: 'm-wrap',
        temperature: 165,
        action: 'wrap',
        smokerTarget: 275,
        state: 'acknowledged',
        reachedAt: frozenIso(-60 * 60_000),
        acknowledgedAt: frozenIso(-55 * 60_000),
      },
      { id: 'm-pull', temperature: 203, action: 'pull', state: 'pending' },
    ],
  },
  {
    id: 'cut-ribs',
    name: 'Spare ribs',
    meatType: 'pork',
    foodPort: 2,
    milestones: [
      {
        id: 'm-ribs',
        temperature: 140,
        action: 'spritz',
        state: 'reached',
        reachedAt: frozenIso(-60_000),
      },
    ],
  },
];

/**
 * The Owner's change to the started cook's Smoker Target on iOS (#372): the
 * 225 °F the form sends at the start, raised to 275 °F during the second
 * bucket, so the chart's step line rises at the third.
 */
function smokerTargetChanges(startTime: string): SmokerTargetChange[] {
  const start = Date.parse(startTime);
  return [{ temperature: 275, setAt: new Date(start + 1.5 * BUCKET_SECONDS * 1000).toISOString() }];
}

/** The code the fake device shows; the spec's example, not a real device's. */
const CLAIM_CODE = '7K3M-9QXR-2HTV';

test('sign in, claim the device, start a cook, see its Cuts and Milestones, a pushed reading and the chart, stop the cook, release the device', async ({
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
    claimCode: CLAIM_CODE,
    cuts: CUTS,
    smokerTargetChanges,
  });

  await blockTheInternet(page, appOrigin, escaped);
  await page.route(`${appOrigin}/config.json`, route => route.fulfill({ json: TEST_CONFIG }));
  // HAR-121: the browser and the fakes share one frozen instant, so the pushed
  // reading is 0 s old (live, never stale) however long the run takes.
  await freezeClock(page);
  await entra.install(page);
  await api.install(page);
  await hub.install(page);

  // Sign in: the real loginRedirect, authorize redirect and PKCE code exchange.
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sign in to MeatGeek' })).toBeVisible();
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('banner')).toContainText(TEST_USER.name);
  expect(entra.authorizeRequests).toHaveLength(1);
  expect(entra.tokenRequests.map(body => body.get('grant_type'))).toEqual(['authorization_code']);

  // Claim: no device yet. The onboarding link carries the id, never the code.
  await expect(page.getByText(/You have no devices yet/)).toBeVisible();
  await page.getByRole('link', { name: 'Claim a device' }).click();
  await expect(page).toHaveURL(/\/devices\/claim$/);
  await page.goto(`/devices/claim?deviceId=${encodeURIComponent(DEVICE.id)}`);
  const claim = page.getByRole('form', { name: 'Claim a device' });
  await expect(claim.getByLabel('Device ID')).toHaveValue(DEVICE.id);
  // A wrong code first: refused, the form stays.
  await claim.getByLabel('Claim code').fill('0000-0000-0000');
  await claim.getByLabel('Name', { exact: true }).fill(DEVICE.name);
  await claim.getByRole('button', { name: 'Claim device' }).click();
  await expect(claim.getByRole('alert')).toContainText("That code doesn't match this device");
  // Typed lower case with spaces, shown as the device shows it.
  await claim.getByLabel('Claim code').fill('');
  await claim.getByLabel('Claim code').pressSequentially('7k3m 9qxr 2htv');
  await expect(claim.getByLabel('Claim code')).toHaveValue(CLAIM_CODE);
  await claim.getByRole('button', { name: 'Claim device' }).click();

  // Devices: the claimed device, and a cook started on it.
  await expect(page).toHaveURL(/\/$/);
  const row = page.getByRole('row').filter({ hasText: DEVICE.name });
  await expect(row).toContainText(DEVICE.id);
  await expect(row.getByTestId('device-connection')).toHaveText('Live · last Reading 12 s ago');
  await row.getByRole('button', { name: 'Start cook' }).click();
  const form = page.getByRole('form', { name: `Start a cook on ${DEVICE.name}` });
  await form.getByLabel('Name', { exact: true }).fill('Saturday brisket');
  await form.getByLabel('Smoker target (°F)').fill('225');
  await form.getByRole('button', { name: 'Start', exact: true }).click();

  await expect(page).toHaveURL(/\/cooks\/[^/]+$/);
  const cookId = decodeURIComponent(new URL(page.url()).pathname.split('/').pop() as string);
  expect(cookId).toMatch(UUID);
  await expect(page.getByRole('heading', { name: 'Saturday brisket' })).toBeVisible();

  // The current Smoker Target and the Smoker Range, read-only.
  const field = (label: string) =>
    page.locator('.cook-fields dt', { hasText: new RegExp(`^${label}$`) }).locator('+ dd');
  await expect(field('Smoker target')).toHaveText('275 °F');
  await expect(field('Smoker range')).toHaveText('± 25 °F');

  // Cuts by Food Port, each Milestone with its state.
  const cuts = page.getByRole('region', { name: 'Cuts' });
  const flat = cuts.getByRole('listitem', { name: 'Food 1: Brisket flat' });
  const ribs = cuts.getByRole('listitem', { name: 'Food 2: Spare ribs' });
  await expect(flat.getByRole('heading')).toHaveText('Food 1 · Brisket flat');
  await expect(flat.locator('.milestone')).toHaveCount(2);
  await expect(flat.locator('.milestone[data-state="acknowledged"]')).toContainText(
    '165 °F · wrap · smoker to 275 °F'
  );
  await expect(flat.locator('.milestone[data-state="pending"]')).toContainText('203 °F · pull');
  await expect(ribs.locator('.milestone[data-state="reached"]')).toContainText('140 °F · spritz');
  await expect(ribs.locator('.milestone-state')).toHaveText(/^Reached /);
  // While active: Acknowledge on the reached Milestone only (#624), and Edit targets (#1069).
  await expect(cuts.getByRole('button')).toHaveText(['Acknowledge']);
  await expect(page.getByRole('button', { name: 'Edit targets' })).toBeVisible();
  await expect(ribs.getByRole('button', { name: 'Acknowledge spritz' })).toBeVisible();

  // Live panel: connected, no reading yet; the fake Device has no IoT Hub state.
  const panel = page.getByTestId('cook-live-panel');
  await expect(panel).toHaveAttribute('data-state', 'unknown');
  expect(hub.connectedCount).toBe(1);

  // One pushed `temperature` message makes it live.
  hub.push('temperature', {
    deviceId: DEVICE.id,
    cookId,
    timestamp: frozenIso(),
    enqueuedTimeUtc: frozenIso(),
    smokerTemp: 231.4,
    food1Temp: 141.2,
  });
  await expect(panel).toHaveAttribute('data-state', 'live');
  await expect(panel.locator('[data-channel="smoker"] dd')).toHaveText('231.4 °F');
  await expect(panel.locator('[data-channel="food1"] dd')).toHaveText('141.2 °F');

  // Chart: the fake's buckets, then the pushed reading after them.
  const chart = page.getByTestId('cook-chart');
  await expect(chart).toHaveAttribute('data-state', 'loaded');
  await expect(chart.locator('.chart-frame')).toHaveAttribute(
    'data-rows',
    String(CHART_BUCKETS + 1)
  );
  await expect(chart.locator('.recharts-wrapper > svg.recharts-surface')).toBeVisible();
  // One line per Probe Line; the smoker line's path has a vertex per row (M, then an L each).
  const vertices = new RegExp(`^M[^ML]+(L[^ML]+){${CHART_BUCKETS}}$`);
  await expect(chart.locator('.chart-line-smoker path.recharts-line-curve')).toHaveAttribute(
    'd',
    vertices
  );
  await expect(chart.locator('.chart-line-food1 path.recharts-line-curve')).toHaveCount(1);
  // The Smoker Target step line: 225 for the first two buckets, then 275 from
  // the third to the pushed reading. Its path's heights, run together, are two
  // levels, the second higher (a smaller y), and it rises straight up.
  const step = chart.locator('.chart-line-smoker-target path.recharts-line-curve');
  await expect(step).toHaveAttribute('stroke-dasharray', '6 4');
  const stepVertices = ((await step.getAttribute('d')) ?? '')
    .split(/[ML]/)
    .filter(Boolean)
    .map(pair => pair.split(',').map(Number));
  const levels = stepVertices.map(([, y]) => y).filter((y, i, ys) => i === 0 || y !== ys[i - 1]);
  expect(levels).toHaveLength(2);
  expect(levels[1]).toBeLessThan(levels[0]);
  const rise = stepVertices.findIndex(([, y]) => y === levels[1]);
  expect(stepVertices[rise][0]).toBe(stepVertices[rise - 1][0]);

  // Stop, with the confirm step.
  await page.getByRole('button', { name: 'Stop cook' }).click();
  await page
    .getByRole('group', { name: 'Confirm stop' })
    .getByRole('button', { name: 'Yes, stop cook' })
    .click();
  await expect(page.locator('dt:text-is("Status") + dd')).toHaveText('completed');
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Stop cook' })).toHaveCount(0);
  // A completed Cook's Cuts are read-only.
  await expect(cuts.getByRole('button')).toHaveCount(0);

  // Release, with the confirm step: the device leaves the list.
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Devices' })
    .click();
  await row.getByRole('button', { name: 'Release' }).click();
  const confirmRelease = page.getByRole('group', { name: `Confirm release of ${DEVICE.name}` });
  await expect(confirmRelease).toContainText("You'll need a new code from the device");
  await confirmRelease.getByRole('button', { name: 'Yes, release' }).click();
  await expect(row).toHaveCount(0);
  await expect(page.getByText(/You have no devices yet/)).toBeVisible();

  // What the fake API received.
  expect(api.calls('POST', '/devices/claim').map(r => r.body)).toEqual([
    { deviceId: DEVICE.id, claimCode: '0000-0000-0000', name: DEVICE.name },
    { deviceId: DEVICE.id, claimCode: CLAIM_CODE, name: DEVICE.name },
  ]);
  expect(api.calls('DELETE', `/devices/${DEVICE.id}`)).toHaveLength(1);
  expect(api.claimed).toBe(false);
  expect(api.calls('POST', `/cooks/${cookId}/stop`)).toHaveLength(1);
  const starts = api.calls('POST', '/cooks');
  expect(starts).toHaveLength(1);
  expect(starts[0].body).toEqual({
    id: cookId,
    deviceId: DEVICE.id,
    name: 'Saturday brisket',
    smokerTarget: 225,
  });
  expect(api.requests.filter(r => r.authorization !== `Bearer ${entra.accessToken}`)).toEqual([]);
  expect(api.unexpected).toEqual([]);
  expect(entra.unexpected).toEqual([]);
  expect(hub.unexpected).toEqual([]);
  expect(escaped).toEqual([]);
});
