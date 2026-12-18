import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { ApiProvider } from '../api/api-context';
import {
  createApiClient,
  type ApiClient,
  type Cook,
  type Cut,
  type Device,
  type Milestone,
} from '../api/client';
import { InteractionRedirectError } from '../auth/token';
import { AppRoutes } from '../app/app';
import { HubFactoryProvider } from '../live/hub-context';
import {
  BRISKET_BOX,
  OFFSET,
  TEST_CONFIG,
  apiPath,
  createFakeHubs,
  deferred,
  installFetch,
  jsonResponse,
  makeCook,
  makeCookChanged,
  type RecordedRequest,
} from '../test/fakes';
import { createTestClient, renderPages } from '../test/render';
import { formatDateTime } from './time';

const COOK = makeCook({
  id: 'cook-1',
  name: 'Saturday brisket',
  startTime: '2026-11-20T14:00:00.000Z',
  smokerTarget: 225,
  notes: 'Post oak, wrapped at 165',
});
const STOPPED_AT = '2026-11-20T23:15:00.000Z';

/**
 * GET /devices (`devices` answers it; the default lists `device`), GET
 * /cooks/cook-1 answering `cook`, and `stop` answering each stop.
 */
function fakeApi(
  cook: Cook | null,
  stop: (req: RecordedRequest) => Response = () =>
    jsonResponse(200, { ...COOK, status: 'completed', endTime: STOPPED_AT }),
  device: Device = BRISKET_BOX,
  devices: () => Response | Promise<Response> = () => jsonResponse(200, { devices: [device] })
) {
  return installFetch(req => {
    const path = apiPath(req);
    if (path === '/devices') return devices();
    if (req.method === 'GET' && path === '/cooks/cook-1') {
      return cook
        ? jsonResponse(200, cook)
        : jsonResponse(404, {
            error: 'NOT_FOUND',
            message: 'Cook not found',
            requestId: 'req-404',
          });
    }
    if (req.method === 'POST' && path === '/cooks/cook-1/stop') return stop(req);
    // The chart (src/cooks/cook-chart.spec.tsx tests it): no points.
    if (req.method === 'GET' && path === '/cooks/cook-1/chart') {
      return jsonResponse(200, {
        cookId: 'cook-1',
        deviceId: BRISKET_BOX.id,
        startTime: COOK.startTime,
        bucketSeconds: 60,
        points: [],
      });
    }
    // The connection's calls and the live panel's Device read (src/cooks/use-open-cook.spec.tsx
    // and src/live/live-panel.spec.tsx test them).
    if (path === `/devices/${BRISKET_BOX.id}`) return jsonResponse(200, BRISKET_BOX);
    if (req.method === 'POST' && path === '/negotiate') {
      return jsonResponse(200, { url: 'https://mg.service.signalr.net/client/', accessToken: 't' });
    }
    if (path === `/temperatures/current/${BRISKET_BOX.id}`) {
      return jsonResponse(404, { error: 'NO_READINGS', message: 'No reading', requestId: 'r' });
    }
    return jsonResponse(500, {
      error: 'INTERNAL_SERVER_ERROR',
      message: 'unexpected',
      requestId: 'r',
    });
  });
}

/**
 * The real client, whose token getter works until `expire()`; after it, every
 * call stops as it does when MSAL must leave the page to sign in again.
 */
function redirectingClient() {
  let expired = false;
  const client = createApiClient({
    baseUrl: TEST_CONFIG.apiBaseUrl,
    getToken: async () => {
      if (expired) throw new InteractionRedirectError();
      return 'test-token';
    },
  });
  return {
    client,
    expire: () => {
      expired = true;
    },
  };
}

function field(label: string): string | null {
  const term = screen.getByText(label, { selector: 'dt' });
  return (term.nextElementSibling as HTMLElement).textContent;
}

function stops(requests: RecordedRequest[]) {
  return requests.filter(r => r.method === 'POST' && apiPath(r).endsWith('/stop'));
}

describe('cook detail', () => {
  afterEach(() => jest.useRealTimers());

  it('renders the cook: name, device, times, smoker target, notes', async () => {
    fakeApi(COOK);
    renderPages('/cooks/cook-1');

    expect(screen.getByText('Loading cook…')).toBeTruthy();
    expect(await screen.findByRole('heading', { name: 'Saturday brisket' })).toBeTruthy();
    await waitFor(() => expect(field('Device')).toBe('Brisket Box'));
    expect(field('Status')).toBe('active');
    expect(field('Started')).toBe(formatDateTime(COOK.startTime));
    expect(field('Elapsed')).toMatch(/^\d+:\d\d:\d\d$/);
    expect(field('Smoker target')).toBe('225 °F');
    expect(field('Notes')).toBe('Post oak, wrapped at 165');
    expect(screen.queryByText('Ended', { selector: 'dt' })).toBeNull();
  });

  it('shows the current Smoker Target and the Smoker Range, read-only', async () => {
    fakeApi({
      ...COOK,
      smokerTarget: 275,
      smokerTargets: [
        { temperature: 225, setAt: COOK.startTime },
        { temperature: 275, setAt: '2026-11-20T18:00:00.000Z' },
      ],
      smokerRange: 20,
    });
    renderPages('/cooks/cook-1');
    await screen.findByRole('heading', { name: 'Saturday brisket' });
    await waitFor(() => expect(field('Device')).toBe('Brisket Box'));
    expect(field('Smoker target')).toBe('275 °F');
    expect(field('Smoker range')).toBe('± 20 °F');
    expect(screen.queryByRole('spinbutton')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it("shows the Smoker Target and Smoker Range in a celsius device's unit", async () => {
    fakeApi({ ...COOK, smokerRange: 25 }, undefined, {
      ...BRISKET_BOX,
      configuration: { temperatureUnit: 'celsius' },
    });
    renderPages('/cooks/cook-1');
    await screen.findByRole('heading', { name: 'Saturday brisket' });
    // 225 °F = 107.2 °C; a range of 25 °F is 13.9 °C wide.
    await waitFor(() => expect(field('Smoker target')).toBe('107.2 °C'));
    expect(field('Smoker range')).toBe('± 13.9 °C');
  });

  it('has the live panel and chart region for an active cook, and no live panel once completed', async () => {
    fakeApi(COOK);
    const { unmount } = renderPages('/cooks/cook-1');
    await screen.findByRole('heading', { name: 'Saturday brisket' });
    expect(screen.getByTestId('cook-live-panel').getAttribute('aria-label')).toBe('Live readings');
    expect(screen.getByTestId('cook-chart').getAttribute('aria-label')).toBe('Temperature chart');
    unmount();

    fakeApi({ ...COOK, status: 'completed', endTime: STOPPED_AT });
    renderPages('/cooks/cook-1');
    await screen.findByRole('heading', { name: 'Saturday brisket' });
    expect(screen.queryByTestId('cook-live-panel')).toBeNull();
    expect(screen.getByTestId('cook-chart')).toBeTruthy();
    expect(field('Ended')).toBe(formatDateTime(STOPPED_AT));
    expect(screen.queryByText('Elapsed', { selector: 'dt' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop cook' })).toBeNull();
  });

  it('shows dashes for fields an older cook does not have', async () => {
    fakeApi(makeCook({ id: 'cook-1', status: 'completed' }));
    renderPages('/cooks/cook-1');
    await screen.findByRole('heading', { name: 'Saturday brisket' });
    for (const label of ['Smoker target', 'Smoker range', 'Notes']) {
      expect(field(label)).toBe('—');
    }
  });

  it('updates the elapsed time once a second', async () => {
    jest.useFakeTimers({ now: new Date('2026-11-20T15:00:00.000Z') });
    fakeApi(COOK);
    renderPages('/cooks/cook-1');
    await screen.findByRole('heading', { name: 'Saturday brisket' });

    expect(field('Elapsed')).toBe('1:00:00');
    act(() => jest.advanceTimersByTime(1000));
    expect(field('Elapsed')).toBe('1:00:01');
    act(() => jest.advanceTimersByTime(61_000));
    expect(field('Elapsed')).toBe('1:01:02');
  });

  it('renders "This cook was not found" with a link back on 404', async () => {
    fakeApi(null);
    renderPages('/cooks/cook-1');
    expect(await screen.findByRole('heading', { name: 'This cook was not found' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to cooks' }).getAttribute('href')).toBe('/cooks');
  });

  it('stops only after confirming, then shows the cook completed with its end time', async () => {
    const { requests } = fakeApi(COOK);
    renderPages('/cooks/cook-1');

    await userEvent.click(await screen.findByRole('button', { name: 'Stop cook' }));
    expect(stops(requests)).toHaveLength(0);
    const confirm = screen.getByRole('group', { name: 'Confirm stop' });

    await userEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(stops(requests)).toHaveLength(0);

    await userEvent.click(screen.getByRole('button', { name: 'Stop cook' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, stop cook' }));

    await waitFor(() => expect(field('Status')).toBe('completed'));
    expect(field('Ended')).toBe(formatDateTime(STOPPED_AT));
    expect(stops(requests).map(apiPath)).toEqual(['/cooks/cook-1/stop']);
    expect(stops(requests)[0].body).toBeUndefined();
    expect(screen.queryByRole('button', { name: 'Stop cook' })).toBeNull();
    expect(screen.queryByTestId('cook-live-panel')).toBeNull();
  });

  it('on 503 DEVICE_TWIN_UPDATE_FAILED offers Retry, which resends the stop', async () => {
    let calls = 0;
    const { requests } = fakeApi(COOK, () =>
      ++calls === 1
        ? jsonResponse(503, {
            error: 'DEVICE_TWIN_UPDATE_FAILED',
            message: 'The device twin could not be updated.',
            requestId: 'req-503',
            cookId: 'cook-1',
            reason: 'TWIN_UPDATE_FAILED',
          })
        : jsonResponse(200, { ...COOK, status: 'completed', endTime: STOPPED_AT })
    );
    renderPages('/cooks/cook-1');

    await userEvent.click(await screen.findByRole('button', { name: 'Stop cook' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, stop cook' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The cook was stopped, but the device was not told');
    expect(alert.textContent).not.toContain('device twin');
    expect(alert.textContent).toContain('req-503');
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(field('Status')).toBe('completed'));
    expect(stops(requests).map(apiPath)).toEqual(['/cooks/cook-1/stop', '/cooks/cook-1/stop']);
  });

  it.each([
    [404, 'NOT_FOUND', 'Cook not found'],
    [403, 'DEVICE_NOT_OWNED', 'Device not owned by the caller'],
  ])('on stop %i %s shows the problem', async (status, error, message) => {
    fakeApi(COOK, () => jsonResponse(status, { error, message, requestId: `req-${status}` }));
    renderPages('/cooks/cook-1');

    await userEvent.click(await screen.findByRole('button', { name: 'Stop cook' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, stop cook' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(message);
    expect(alert.textContent).toContain(`req-${status}`);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(field('Status')).toBe('active');
  });
});

describe('cook detail: Cuts and Milestones', () => {
  const CUTS_COOK = makeCook({
    id: 'cook-1',
    cuts: [
      {
        id: 'cut-ribs',
        name: 'Spare ribs',
        meatType: 'pork',
        foodPort: 3,
        milestones: [{ id: 'm-ribs', temperature: 195, action: 'pull', state: 'pending' }],
      },
      {
        id: 'cut-flat',
        name: 'Brisket flat',
        meatType: 'brisket',
        weight: 12.5,
        foodPort: 1,
        milestones: [
          { id: 'm-pull', temperature: 203, action: 'pull', state: 'pending' },
          {
            id: 'm-wrap',
            temperature: 165,
            action: 'wrap',
            smokerTarget: 275,
            state: 'acknowledged',
            reachedAt: '2026-11-20T18:00:00.000Z',
            acknowledgedAt: '2026-11-20T18:05:00.000Z',
          },
          {
            id: 'm-spritz',
            temperature: 180,
            action: 'spritz',
            state: 'reached',
            reachedAt: '2026-11-20T19:30:00.000Z',
          },
        ],
      },
    ],
  });

  function cutItems() {
    return within(screen.getByRole('region', { name: 'Cuts' })).getAllByRole('listitem', {
      name: /^Food \d/,
    });
  }

  it('lists each Cut by Food Port with its label, and its Milestones with their state', async () => {
    fakeApi(CUTS_COOK);
    renderPages('/cooks/cook-1');
    await screen.findByRole('heading', { name: 'Saturday brisket' });

    const cuts = cutItems();
    expect(cuts.map(cut => cut.getAttribute('aria-label'))).toEqual([
      'Food 1: Brisket flat',
      'Food 3: Spare ribs',
    ]);
    const [flat, ribs] = cuts;
    expect(within(flat).getByRole('heading').textContent).toBe('Food 1 · Brisket flat');
    expect(within(flat).getByText('brisket · 12.5 lb')).toBeTruthy();
    expect(within(ribs).getByText('pork')).toBeTruthy();

    // Milestones by temperature, each with its state.
    const flatMilestones = within(flat).getAllByRole('listitem');
    expect(flatMilestones.map(m => m.getAttribute('data-state'))).toEqual([
      'acknowledged',
      'reached',
      'pending',
    ]);
    expect(flatMilestones[0].textContent).toBe(
      `165 °F · wrap · smoker to 275 °F` +
        `Acknowledged ${formatDateTime('2026-11-20T18:05:00.000Z')}`
    );
    expect(within(flatMilestones[1]).getByText(/^Reached/).textContent).toBe(
      `Reached ${formatDateTime('2026-11-20T19:30:00.000Z')}`
    );
    expect(within(flatMilestones[2]).getByText('Pending')).toBeTruthy();
    expect(within(flatMilestones[2]).getByText('203 °F · pull')).toBeTruthy();
    expect(
      within(ribs)
        .getAllByRole('listitem')
        .map(m => m.getAttribute('data-state'))
    ).toEqual(['pending']);
  });

  it.each(['completed', 'cancelled'] as const)(
    'a %s Cook has no Edit targets and no Acknowledge',
    async status => {
      fakeApi({ ...CUTS_COOK, status, endTime: STOPPED_AT });
      renderPages('/cooks/cook-1');
      await screen.findByRole('heading', { name: 'Saturday brisket' });
      const region = screen.getByRole('region', { name: 'Cuts' });
      expect(within(region).getByText(/^Reached/)).toBeTruthy();
      expect(within(region).queryByRole('button')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Edit targets' })).toBeNull();
    }
  );

  it('says so when the cook has no Cuts, or a Cut has no Milestones', async () => {
    fakeApi(makeCook({ id: 'cook-1' }));
    const { unmount } = renderPages('/cooks/cook-1');
    await screen.findByRole('heading', { name: 'Saturday brisket' });
    expect(within(screen.getByRole('region', { name: 'Cuts' })).getByText('No cuts.')).toBeTruthy();
    unmount();

    fakeApi(
      makeCook({
        id: 'cook-1',
        cuts: [{ id: 'c', name: 'Butt', meatType: 'pork', foodPort: 2, milestones: [] }],
      })
    );
    renderPages('/cooks/cook-1');
    await screen.findByRole('heading', { name: 'Saturday brisket' });
    const [butt] = cutItems();
    expect(within(butt).getByText('No milestones.')).toBeTruthy();
  });

  it("shows no °F while the Device's unit is loading, then the celsius Device's °C (#649)", async () => {
    const celsius: Device = { ...BRISKET_BOX, configuration: { temperatureUnit: 'celsius' } };
    const devices = deferred<Response>();
    const cook = makeCook({
      ...COOK,
      smokerRange: 25,
      cuts: [
        {
          id: 'c',
          name: 'Butt',
          meatType: 'pork',
          foodPort: 2,
          milestones: [
            { id: 'm', temperature: 203, action: 'pull', smokerTarget: 275, state: 'pending' },
          ],
        },
      ],
    });
    const { requests } = fakeApi(cook, undefined, celsius, () => devices.promise);
    renderPages('/cooks/cook-1');

    // The cook has answered; /devices has not.
    await waitFor(() => expect(requests.some(r => apiPath(r) === '/cooks/cook-1')).toBe(true));
    await act(async () => {});
    expect(document.body.textContent).not.toContain('°F');

    await act(async () => devices.resolve(jsonResponse(200, { devices: [celsius] })));
    await waitFor(() => expect(field('Smoker target')).toBe('107.2 °C'));
    expect(field('Smoker range')).toBe('± 13.9 °C');
    expect(within(cutItems()[0]).getByText('95 °C · pull · smoker to 135 °C')).toBeTruthy();
    expect(document.body.textContent).not.toContain('°F');
  });

  it("shows no temperatures when the Device's unit cannot be read, and says why (#649)", async () => {
    fakeApi({ ...COOK, smokerRange: 25 }, undefined, BRISKET_BOX, () =>
      jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'down', requestId: 'r' })
    );
    renderPages('/cooks/cook-1');

    await screen.findByRole('heading', { name: 'Saturday brisket' });
    expect(
      await screen.findByText("Temperatures are not shown: this cook's Device could not be read.")
    ).toBeTruthy();
    expect(field('Smoker target')).toBe('—');
    expect(field('Smoker range')).toBe('—');
    expect(screen.queryByRole('region', { name: 'Cuts' })).toBeNull();
    expect(screen.queryByTestId('cook-chart')).toBeNull();
    expect(document.body.textContent).not.toMatch(/°[FC]/);
  });

  it("shows no temperatures, and says why, when the cook's Device is no longer listed (#649)", async () => {
    // The caller's other Device is listed: its unit is not this cook's.
    fakeApi({ ...COOK, smokerRange: 25 }, undefined, BRISKET_BOX, () =>
      jsonResponse(200, { devices: [OFFSET] })
    );
    renderPages('/cooks/cook-1');

    await screen.findByRole('heading', { name: 'Saturday brisket' });
    expect(
      await screen.findByText(
        "Temperatures are not shown: this cook's Device is no longer yours, so its unit is not known."
      )
    ).toBeTruthy();
    expect(screen.queryByText(/could not be read/)).toBeNull();
    expect(field('Smoker target')).toBe('—');
    expect(screen.queryByTestId('cook-chart')).toBeNull();
    expect(document.body.textContent).not.toMatch(/°[FC]/);
  });

  it("shows Milestone and Smoker Target temperatures in the device's unit", async () => {
    fakeApi(
      makeCook({
        id: 'cook-1',
        smokerTarget: 257,
        cuts: [
          {
            id: 'c',
            name: 'Butt',
            meatType: 'pork',
            foodPort: 2,
            milestones: [
              { id: 'm', temperature: 203, action: 'pull', smokerTarget: 275, state: 'pending' },
            ],
          },
        ],
      }),
      undefined,
      { ...BRISKET_BOX, configuration: { temperatureUnit: 'celsius' } }
    );
    renderPages('/cooks/cook-1');
    await screen.findByRole('heading', { name: 'Saturday brisket' });
    await waitFor(() => expect(field('Smoker target')).toBe('125 °C'));
    const [butt] = cutItems();
    expect(within(butt).getByText('95 °C · pull · smoker to 135 °C')).toBeTruthy();
  });
});

describe('cook detail: Edit targets (#1069) and Acknowledge a Milestone (#624)', () => {
  const REACHED_AT = '2026-11-20T18:00:00.000Z';
  const ACKNOWLEDGED_AT = '2026-11-20T18:05:00.000Z';
  const WRAP: Milestone = {
    id: 'm-wrap',
    temperature: 165,
    action: 'wrap',
    smokerTarget: 275,
    state: 'reached',
    reachedAt: REACHED_AT,
  };
  const FLAT: Cut = {
    id: 'cut-flat',
    name: 'Brisket flat',
    meatType: 'brisket',
    weight: 12.5,
    foodPort: 1,
    milestones: [WRAP, { id: 'm-pull', temperature: 203, action: 'pull', state: 'pending' }],
  };
  const CUT_COOK: Cook = { ...COOK, smokerRange: 25, cuts: [FLAT] };
  const targetsPath = '/cooks/cook-1/targets';
  const ackPath = '/cooks/cook-1/milestones/m-wrap/acknowledge';

  /** fakeApi(cook), with `method path` answered by `respond`. */
  function withRoute(
    cook: Cook,
    method: string,
    path: string,
    respond: (req: RecordedRequest) => Response | Promise<Response>,
    device: Device = BRISKET_BOX
  ) {
    const { requests, fetchMock } = fakeApi(cook, undefined, device);
    const others = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (sent, init) => {
      // The client always sends a Request.
      const input = sent instanceof Request ? sent : new Request(sent, init);
      const text = await input.clone().text();
      const recorded: RecordedRequest = {
        method: input.method,
        url: input.url,
        headers: input.headers,
        body: text === '' ? undefined : JSON.parse(text),
      };
      if (input.method === method && apiPath(recorded) === path) {
        requests.push(recorded);
        return respond(recorded);
      }
      return others!(input);
    });
    return {
      requests: () => requests.filter(r => r.method === method && apiPath(r) === path),
      all: () => requests,
    };
  }

  async function openPage() {
    renderPages('/cooks/cook-1');
    await screen.findByRole('heading', { name: 'Saturday brisket' });
    await waitFor(() => expect(field('Device')).toBe('Brisket Box'));
    return screen.getByRole('region', { name: 'Cuts' });
  }

  const rangePath = '/cooks/cook-1/smoker-range';

  /** Opens Edit targets and answers its form. */
  async function openEditor() {
    const region = await openPage();
    await userEvent.click(screen.getByRole('button', { name: 'Edit targets' }));
    return { region, form: screen.getByRole('form', { name: 'Edit targets' }) };
  }

  /** Renames Cut 1, so Save has a Cut change to send. */
  async function renameCut(form: HTMLElement, name = 'Whole brisket') {
    const input = within(within(form).getByRole('group', { name: 'Cut 1' })).getByLabelText('Name');
    await userEvent.clear(input);
    await userEvent.type(input, name);
  }

  async function retype(form: HTMLElement, label: string, value: string) {
    const input = within(form).getByLabelText(label);
    await userEvent.clear(input);
    if (value !== '') await userEvent.type(input, value);
  }

  /**
   * Adds `method path` to the fetch withRoute installed, answered by
   * `respond`; answers the bodies it was sent.
   */
  function alsoRoute(method: string, path: string, respond: (body: unknown) => Response) {
    const bodies: unknown[] = [];
    const fetchMock = jest.mocked(globalThis.fetch);
    const others = fetchMock.getMockImplementation();
    if (others === undefined) throw new Error('withRoute installs the fetch first');
    fetchMock.mockImplementation(async (sent, init) => {
      // The client always sends a Request.
      const input = sent instanceof Request ? sent : new Request(sent, init);
      const text = await input.clone().text();
      const body: unknown = text === '' ? undefined : JSON.parse(text);
      const recorded = { method: input.method, url: input.url, headers: input.headers, body };
      if (input.method === method && apiPath(recorded) === path) {
        bodies.push(body);
        return respond(body);
      }
      return others(input, init);
    });
    return bodies;
  }

  const save = (form: HTMLElement) =>
    userEvent.click(within(form).getByRole('button', { name: 'Save targets' }));

  it('a running Cook has Edit targets; it opens the form filled from the Cook, and Cancel leaves it as it was', async () => {
    withRoute(CUT_COOK, 'PUT', targetsPath, () => jsonResponse(500, {}));
    const { region, form } = await openEditor();

    expect(within(form).getByLabelText('Smoker target (°F)')).toHaveProperty('value', '225');
    expect(within(form).getByLabelText('Smoker range (± °F)')).toHaveProperty('value', '25');
    const cut = within(form).getByRole('group', { name: 'Cut 1' });
    expect(within(cut).getByLabelText('Name')).toHaveProperty('value', 'Brisket flat');
    expect(within(cut).getByLabelText('Kind of meat')).toHaveProperty('value', 'brisket');
    expect(within(cut).getByLabelText(/Weight/)).toHaveProperty('value', '12.5');
    expect(within(cut).getByLabelText('Food Port')).toHaveProperty('value', '1');
    const first = within(cut).getByRole('group', { name: 'Milestone 1' });
    expect(within(first).getByLabelText('Temperature (°F)')).toHaveProperty('value', '165');
    expect(within(first).getByLabelText('Action')).toHaveProperty('value', 'wrap');
    expect(within(first).getByLabelText(/Smoker target/)).toHaveProperty('value', '275');
    // The start form's Cuts editor: Add cut, Add milestone, Remove.
    expect(within(form).getByRole('button', { name: 'Add cut' })).toBeTruthy();
    expect(within(cut).getByRole('button', { name: 'Add milestone' })).toBeTruthy();

    await userEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('form', { name: 'Edit targets' })).toBeNull();
    expect(within(region).getByRole('listitem', { name: 'Food 1: Brisket flat' })).toBeTruthy();
  });

  it('targets only: saves every Cut with PUT targets, keeps the Smoker Target, sends no range, and shows the Cook the API returns', async () => {
    const { requests, all } = withRoute(CUT_COOK, 'PUT', targetsPath, () =>
      jsonResponse(200, {
        ...CUT_COOK,
        cuts: [
          { ...FLAT, name: 'Whole brisket', foodPort: 3 },
          { id: 'x', name: 'Butt', meatType: 'pork', foodPort: 1, milestones: [] },
        ],
      })
    );
    const { region, form } = await openEditor();
    await renameCut(form);
    // Move the Cut to another Food Port, then add one on the port it left.
    await userEvent.selectOptions(
      within(within(form).getByRole('group', { name: 'Cut 1' })).getByLabelText('Food Port'),
      '3'
    );
    await userEvent.click(within(form).getByRole('button', { name: 'Add cut' }));
    const added = within(form).getByRole('group', { name: 'Cut 2' });
    await userEvent.type(within(added).getByLabelText('Name'), 'Butt');
    await userEvent.type(within(added).getByLabelText('Kind of meat'), 'pork');
    await save(form);

    await waitFor(() => expect(screen.queryByRole('form', { name: 'Edit targets' })).toBeNull());
    expect(requests()).toHaveLength(1);
    const body = requests()[0].body as { cuts: { id: string }[] };
    expect(body).toEqual({
      smokerTarget: 225,
      cuts: [
        {
          id: 'cut-flat',
          name: 'Whole brisket',
          meatType: 'brisket',
          weight: 12.5,
          foodPort: 3,
          milestones: [
            { id: 'm-wrap', temperature: 165, action: 'wrap', smokerTarget: 275 },
            { id: 'm-pull', temperature: 203, action: 'pull' },
          ],
        },
        { id: body.cuts[1].id, name: 'Butt', meatType: 'pork', foodPort: 1, milestones: [] },
      ],
    });
    expect(all().filter(r => apiPath(r) === rangePath)).toHaveLength(0);
    expect(
      within(region)
        .getAllByRole('listitem', { name: /^Food \d/ })
        .map(cut => cut.getAttribute('aria-label'))
    ).toEqual(['Food 1: Butt', 'Food 3: Whole brisket']);
  });

  it('range only: sends PUT smoker-range and no targets, and shows the new range at once', async () => {
    const ranges = withRoute(CUT_COOK, 'PUT', rangePath, () =>
      jsonResponse(200, { ...CUT_COOK, smokerRange: 15 })
    );
    const { form } = await openEditor();
    await retype(form, 'Smoker range (± °F)', '15');
    await save(form);

    await waitFor(() => expect(field('Smoker range')).toBe('± 15 °F'));
    expect(ranges.requests().map(r => r.body)).toEqual([{ smokerRange: 15 }]);
    expect(ranges.all().filter(r => r.method === 'PUT' && apiPath(r) === targetsPath)).toEqual([]);
    expect(screen.queryByRole('form', { name: 'Edit targets' })).toBeNull();
  });

  it('both: a new Smoker Target and range send PUT targets, then PUT smoker-range, and the page shows both', async () => {
    const targets = withRoute(CUT_COOK, 'PUT', targetsPath, () =>
      jsonResponse(200, { ...CUT_COOK, smokerTarget: 250 })
    );
    const { form } = await openEditor();
    await retype(form, 'Smoker target (°F)', '250');
    await retype(form, 'Smoker range (± °F)', '10');
    const ranges = alsoRoute('PUT', rangePath, () =>
      jsonResponse(200, { ...CUT_COOK, smokerTarget: 250, smokerRange: 10 })
    );
    await save(form);

    await waitFor(() => expect(field('Smoker range')).toBe('± 10 °F'));
    expect(field('Smoker target')).toBe('250 °F');
    expect(targets.requests()[0].body).toMatchObject({ smokerTarget: 250 });
    expect(ranges).toEqual([{ smokerRange: 10 }]);
  });

  it('a blank Smoker Target clears it: PUT targets leaves it out', async () => {
    const { requests } = withRoute(CUT_COOK, 'PUT', targetsPath, () => {
      const { smokerTarget: _cleared, ...rest } = CUT_COOK;
      return jsonResponse(200, rest);
    });
    const { form } = await openEditor();
    await retype(form, 'Smoker target (°F)', '');
    await save(form);

    await waitFor(() => expect(requests()).toHaveLength(1));
    expect(requests()[0].body).not.toHaveProperty('smokerTarget');
    await waitFor(() => expect(field('Smoker target')).toBe('—'));
  });

  it('nothing changed: Save closes the form and sends nothing', async () => {
    const { all } = withRoute(CUT_COOK, 'PUT', targetsPath, () => jsonResponse(500, {}));
    const { form } = await openEditor();
    const before = all().length;
    await save(form);

    expect(screen.queryByRole('form', { name: 'Edit targets' })).toBeNull();
    expect(
      all()
        .slice(before)
        .filter(r => r.method === 'PUT' || apiPath(r) === '/cooks/cook-1')
    ).toEqual([]);
  });

  it('removing every Cut sends cuts: []', async () => {
    const { requests } = withRoute(CUT_COOK, 'PUT', targetsPath, () =>
      jsonResponse(200, { ...CUT_COOK, cuts: [] })
    );
    const { region, form } = await openEditor();
    await userEvent.click(within(form).getByRole('button', { name: 'Remove cut 1' }));
    await save(form);

    await waitFor(() => expect(within(region).getByText('No cuts.')).toBeTruthy());
    expect(requests()[0].body).toEqual({ smokerTarget: 225, cuts: [] });
  });

  it('checks the Cut rules before sending', async () => {
    const { requests } = withRoute(CUT_COOK, 'PUT', targetsPath, () => jsonResponse(500, {}));
    const { form } = await openEditor();
    const cut = within(form).getByRole('group', { name: 'Cut 1' });
    await userEvent.clear(within(cut).getByLabelText('Kind of meat'));
    await save(form);

    expect(within(cut).getByText('Kind of meat is required.')).toBeTruthy();
    expect(requests()).toHaveLength(0);
  });

  it.each([
    ['Smoker target (°F)', 'hot', 'Smoker target must be a number above 0 and at most 1000 °F.'],
    ['Smoker target (°F)', '0', 'Smoker target must be a number above 0 and at most 1000 °F.'],
    ['Smoker range (± °F)', '201', 'Smoker range must be a number above 0 and at most 200 °F.'],
    ['Smoker range (± °F)', '0', 'Smoker range must be a number above 0 and at most 200 °F.'],
    ['Smoker range (± °F)', '', 'Smoker range is required.'],
  ])('an invalid %s (%p) blocks Save and sends nothing', async (label, value, message) => {
    const { all } = withRoute(CUT_COOK, 'PUT', targetsPath, () => jsonResponse(500, {}));
    const { form } = await openEditor();
    await retype(form, label, value);
    await save(form);

    expect(within(form).getByText(message)).toBeTruthy();
    expect(all().filter(r => r.method === 'PUT')).toHaveLength(0);
  });

  // The error code decides, not the status (#904): a 422 VALIDATION_ERROR goes to its field too.
  it.each([400, 422])(
    "shows the API's %i VALIDATION_ERROR about a Cut next to its field",
    async status => {
      withRoute(CUT_COOK, 'PUT', targetsPath, () =>
        jsonResponse(status, {
          error: 'VALIDATION_ERROR',
          message: 'cuts: Each Milestone needs an action',
          requestId: 'r',
        })
      );
      const { form } = await openEditor();
      await renameCut(form);
      await save(form);

      const first = within(form).getByRole('group', { name: 'Milestone 1' });
      expect(await within(first).findByText('cuts: Each Milestone needs an action')).toBeTruthy();
      expect(screen.getByRole('form', { name: 'Edit targets' })).toBeTruthy();
    }
  );

  /** The error a field's control is described by. */
  function errorOf(form: HTMLElement, label: string): string | null | undefined {
    const id = within(form).getByLabelText(label).getAttribute('aria-describedby') ?? '';
    return document.getElementById(id)?.textContent;
  }

  it.each([
    ['Smoker range (± °F)', '30', rangePath, 'smokerRange: too wide'],
    ['Smoker target (°F)', '300', targetsPath, 'smokerTarget: too hot'],
  ])(
    "shows the API's VALIDATION_ERROR about the %s next to it, not as the problem",
    async (label, value, path, message) => {
      withRoute(CUT_COOK, 'PUT', path, () =>
        jsonResponse(400, { error: 'VALIDATION_ERROR', message, requestId: 'r' })
      );
      const { form } = await openEditor();
      await retype(form, label, value);
      await save(form);

      await waitFor(() => expect(errorOf(form, label)).toBe(message));
      expect(within(form).queryByRole('alert')).toBeNull();
    }
  );

  it('a targets save that fails sends no range', async () => {
    const { all } = withRoute(CUT_COOK, 'PUT', targetsPath, () =>
      jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'boom', requestId: 'r' })
    );
    const { form } = await openEditor();
    await retype(form, 'Smoker target (°F)', '240');
    await retype(form, 'Smoker range (± °F)', '20');
    await save(form);

    expect((await within(form).findByRole('alert')).textContent).toMatch(/boom/);
    expect(all().filter(r => apiPath(r) === rangePath)).toHaveLength(0);
  });

  it('409 COOK_NOT_ACTIVE closes the form and says the cook has ended even when reading it again fails', async () => {
    let stopped = false;
    withRoute(CUT_COOK, 'GET', '/cooks/cook-1', () =>
      stopped
        ? jsonResponse(503, { error: 'SERVICE_UNAVAILABLE', message: 'down', requestId: 'r' })
        : jsonResponse(200, CUT_COOK)
    );
    alsoRoute('PUT', targetsPath, () => {
      stopped = true;
      return jsonResponse(409, {
        error: 'COOK_NOT_ACTIVE',
        message: 'not running',
        requestId: 'r',
      });
    });
    const { form } = await openEditor();
    await renameCut(form);
    await save(form);

    expect(await screen.findByText(/This cook has ended/)).toBeTruthy();
    expect(screen.queryByRole('form', { name: 'Edit targets' })).toBeNull();
    expect(field('Status')).toBe('active');
  });

  it('409 COOK_NOT_ACTIVE says the cook has ended and reads it again: no Edit targets', async () => {
    let stopped = false;
    const reads = withRoute(CUT_COOK, 'GET', '/cooks/cook-1', () =>
      jsonResponse(
        200,
        stopped ? { ...CUT_COOK, status: 'completed', endTime: STOPPED_AT } : CUT_COOK
      )
    );
    alsoRoute('PUT', targetsPath, () => {
      stopped = true;
      return jsonResponse(409, {
        error: 'COOK_NOT_ACTIVE',
        message: 'not running',
        requestId: 'r',
      });
    });
    const { form } = await openEditor();
    await renameCut(form);
    await save(form);

    expect((await screen.findByText(/This cook has ended/)).textContent).toMatch(
      'This cook has ended, so it can no longer be changed.'
    );
    await waitFor(() => expect(field('Status')).toBe('completed'));
    expect(screen.queryByRole('form', { name: 'Edit targets' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit targets' })).toBeNull();
    expect(reads.requests().length).toBeGreaterThan(1);
  });

  it('a range that fails after the targets saved shows the saved targets and the problem, keeping the form; Save again sends both and closes it', async () => {
    const { requests } = withRoute(CUT_COOK, 'PUT', targetsPath, () =>
      jsonResponse(200, { ...CUT_COOK, smokerTarget: 240 })
    );
    let rangeFails = true;
    const ranges = alsoRoute('PUT', rangePath, () =>
      rangeFails
        ? jsonResponse(500, {
            error: 'INTERNAL_SERVER_ERROR',
            message: 'range boom',
            requestId: 'r',
          })
        : jsonResponse(200, { ...CUT_COOK, smokerTarget: 240, smokerRange: 20 })
    );
    const { form } = await openEditor();
    await retype(form, 'Smoker target (°F)', '240');
    await retype(form, 'Smoker range (± °F)', '20');
    await save(form);

    expect((await within(form).findByRole('alert')).textContent).toMatch(/range boom/);
    expect(field('Smoker target')).toBe('240 °F');
    expect(screen.getByRole('form', { name: 'Edit targets' })).toBeTruthy();

    // The retry (CODING_STANDARDS: partial failure): the form still differs
    // from the Cook as it opened, so both writes go again; each PUT sets a
    // value, so sending the targets twice is safe.
    rangeFails = false;
    await save(form);

    await waitFor(() => expect(screen.queryByRole('form', { name: 'Edit targets' })).toBeNull());
    expect(field('Smoker target')).toBe('240 °F');
    expect(field('Smoker range')).toBe('± 20 °F');
    expect(requests().map(r => r.body)).toEqual([
      expect.objectContaining({ smokerTarget: 240 }),
      expect.objectContaining({ smokerTarget: 240 }),
    ]);
    expect(ranges).toEqual([{ smokerRange: 20 }, { smokerRange: 20 }]);
  });

  it('shows another failure as the problem, keeping the form, and disables Save while saving', async () => {
    const late = deferred<Response>();
    withRoute(CUT_COOK, 'PUT', targetsPath, () => late.promise);
    const { form } = await openEditor();
    await renameCut(form);
    await save(form);
    expect(within(form).getByRole('button', { name: 'Saving…' })).toHaveProperty('disabled', true);

    late.resolve(
      jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'try later', requestId: 'r' })
    );

    expect(await within(form).findByText(/try later/)).toBeTruthy();
    expect(within(form).getByRole('button', { name: 'Save targets' })).toHaveProperty(
      'disabled',
      false
    );
  });

  it('takes the Smoker Target and the stored Milestones from the Cook as it is at Save, not as it loaded', async () => {
    // fakeApi answers GET /cooks/cook-1 with this object as it is at each call.
    const live: Cook = structuredClone(CUT_COOK);
    const { requests } = withRoute(live, 'PUT', targetsPath, () => jsonResponse(200, live));
    const { form } = await openEditor();
    await renameCut(form);
    // Meanwhile the iPhone acknowledges a Milestone that sets 275 °F, and the
    // pull Milestone's temperature is now stored as 203.04.
    live.smokerTarget = 275;
    live.cuts![0].milestones[1].temperature = 203.04;
    await save(form);

    await waitFor(() => expect(requests()).toHaveLength(1));
    const body = requests()[0].body as { smokerTarget: number; cuts: { milestones: unknown[] }[] };
    expect(body.smokerTarget).toBe(275);
    expect(body.cuts[0].milestones[1]).toEqual({
      id: 'm-pull',
      temperature: 203.04,
      action: 'pull',
    });
  });

  it('a failed read before the PUT shows as the problem and sends nothing', async () => {
    let failReads = false;
    const reads = withRoute(CUT_COOK, 'GET', '/cooks/cook-1', () =>
      failReads
        ? jsonResponse(503, {
            error: 'SERVICE_UNAVAILABLE',
            message: 'cosmos down',
            requestId: 'r',
          })
        : jsonResponse(200, CUT_COOK)
    );
    const { form } = await openEditor();
    await renameCut(form);
    failReads = true;
    await save(form);

    expect((await within(form).findByRole('alert')).textContent).toMatch(/cosmos down/);
    expect(reads.requests().length).toBeGreaterThan(1);
    expect(reads.all().filter(r => r.method === 'PUT')).toHaveLength(0);
    expect(screen.getByRole('form', { name: 'Edit targets' })).toBeTruthy();
  });

  it('shows a network failure as the problem, keeping the form', async () => {
    withRoute(CUT_COOK, 'PUT', targetsPath, () => Promise.reject(new TypeError('Failed to fetch')));
    const { form } = await openEditor();
    await renameCut(form);
    await save(form);

    expect((await within(form).findByRole('alert')).textContent).toMatch(/Failed to fetch/);
    expect(screen.getByRole('form', { name: 'Edit targets' })).toBeTruthy();
  });

  it('a second Save clears the first one’s problem', async () => {
    const message = 'cuts: Each Milestone needs an action';
    let answers = 0;
    withRoute(CUT_COOK, 'PUT', targetsPath, () =>
      answers++ === 0
        ? jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'boom', requestId: 'r' })
        : jsonResponse(400, { error: 'VALIDATION_ERROR', message, requestId: 'r' })
    );
    const { form } = await openEditor();
    await renameCut(form);
    await save(form);
    expect((await within(form).findByRole('alert')).textContent).toMatch(/boom/);

    await save(form);

    const first = within(form).getByRole('group', { name: 'Milestone 1' });
    expect(await within(first).findByText(message)).toBeTruthy();
    expect(within(form).queryByRole('alert')).toBeNull();
  });

  it('shows a 404 NOT_FOUND on Save as the problem, keeping the form', async () => {
    withRoute(CUT_COOK, 'PUT', targetsPath, () =>
      jsonResponse(404, { error: 'NOT_FOUND', message: 'Cook not found', requestId: 'req-404' })
    );
    const { form } = await openEditor();
    await renameCut(form);
    await save(form);

    const alert = await within(form).findByRole('alert');
    expect(alert.textContent).toContain('Cook not found');
    expect(alert.textContent).toContain('req-404');
    expect(screen.getByRole('form', { name: 'Edit targets' })).toBeTruthy();
  });

  it('shows a 400 with a code other than VALIDATION_ERROR that names a field as the problem, not on the field', async () => {
    const message = 'cuts: Each Milestone needs an action';
    withRoute(CUT_COOK, 'PUT', targetsPath, () =>
      jsonResponse(400, { error: 'BAD_REQUEST', message, requestId: 'r' })
    );
    const { form } = await openEditor();
    await renameCut(form);
    await save(form);

    expect((await within(form).findByRole('alert')).textContent).toMatch(message);
    const first = within(form).getByRole('group', { name: 'Milestone 1' });
    expect(within(first).queryByText(message)).toBeNull();
  });

  it('Save targets stays on the page: the form submit does not navigate', async () => {
    withRoute(CUT_COOK, 'PUT', targetsPath, () => jsonResponse(200, CUT_COOK));
    const { form } = await openEditor();

    // fireEvent returns false when the handler prevented the default.
    expect(fireEvent.submit(form)).toBe(false);
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Edit targets' })).toBeNull());
  });

  it("edits a celsius device's targets in °C and sends an untouched temperature as stored", async () => {
    const odd: Cook = {
      ...CUT_COOK,
      smokerRange: 18,
      cuts: [{ ...FLAT, milestones: [{ ...WRAP, temperature: 165.3 }] }],
    };
    const { requests } = withRoute(odd, 'PUT', targetsPath, () => jsonResponse(200, odd), {
      ...BRISKET_BOX,
      configuration: { temperatureUnit: 'celsius' },
    });
    const { form } = await openEditor();
    expect(within(form).getByLabelText('Smoker target (°C)')).toHaveProperty('value', '107.2');
    expect(within(form).getByLabelText('Smoker range (± °C)')).toHaveProperty('value', '10');
    const first = within(form).getByRole('group', { name: 'Milestone 1' });
    expect(within(first).getByLabelText('Temperature (°C)')).toHaveProperty('value', '74.1');
    await renameCut(form);
    await retype(form, 'Smoker range (± °C)', '5');
    const ranges = alsoRoute('PUT', rangePath, () => jsonResponse(200, { ...odd, smokerRange: 9 }));
    await save(form);

    await waitFor(() => expect(ranges).toEqual([{ smokerRange: 9 }]));
    // objectContaining compares each named value exactly: the Milestones as sent, nothing more.
    expect(requests()[0].body).toEqual(
      expect.objectContaining({
        smokerTarget: 225,
        cuts: [
          expect.objectContaining({
            milestones: [{ id: 'm-wrap', temperature: 165.3, action: 'wrap', smokerTarget: 275 }],
          }),
        ],
      })
    );
  });

  it("acknowledges a reached Milestone, then shows its time and the Milestone's Smoker Target", async () => {
    const { requests } = withRoute(CUT_COOK, 'POST', ackPath, () =>
      jsonResponse(200, {
        ...CUT_COOK,
        smokerTarget: 275,
        cuts: [
          {
            ...FLAT,
            milestones: [
              { ...WRAP, state: 'acknowledged', acknowledgedAt: ACKNOWLEDGED_AT },
              FLAT.milestones[1],
            ],
          },
        ],
      })
    );
    const region = await openPage();
    expect(field('Smoker target')).toBe('225 °F');
    // Only the reached Milestone has the button.
    expect(within(region).getAllByRole('button', { name: /^Acknowledge/ })).toHaveLength(1);

    await userEvent.click(within(region).getByRole('button', { name: 'Acknowledge wrap' }));

    await waitFor(() => expect(field('Smoker target')).toBe('275 °F'));
    expect(requests()).toHaveLength(1);
    expect(requests()[0].body).toBeUndefined();
    expect(
      within(region).getByText(`Acknowledged ${formatDateTime(ACKNOWLEDGED_AT)}`)
    ).toBeTruthy();
    expect(within(region).queryByRole('button', { name: /^Acknowledge/ })).toBeNull();
  });

  // The one wiring case: the page draws what useOpenCook reads and is pushed.
  // The pushes, the re-reads and their ordering rules are
  // src/cooks/use-open-cook.spec.tsx's.
  it('#734: a cook_changed push shows a Milestone Reached, with Acknowledge, without a reload', async () => {
    const pending: Cook = {
      ...CUT_COOK,
      cuts: [
        {
          ...FLAT,
          milestones: [
            { id: 'm-wrap', temperature: 165, action: 'wrap', smokerTarget: 275, state: 'pending' },
            FLAT.milestones[1],
          ],
        },
      ],
    };
    let stored: Cook = pending;
    const { requests } = withRoute(pending, 'GET', '/cooks/cook-1', () =>
      jsonResponse(200, stored)
    );
    const hubs = createFakeHubs();
    renderPages('/cooks/cook-1', { createHub: hubs.createHub });
    await screen.findByRole('heading', { name: 'Saturday brisket' });
    await waitFor(() => expect(field('Device')).toBe('Brisket Box'));
    const region = screen.getByRole('region', { name: 'Cuts' });
    await waitFor(() => expect(hubs.hubs).toHaveLength(1));
    // Opening, then the first connect's catch-up (#872).
    await waitFor(() => expect(requests()).toHaveLength(2));
    expect(within(region).queryByRole('button', { name: /^Acknowledge/ })).toBeNull();

    // The Milestone rule reached Wrap: the page reads the cook again.
    stored = CUT_COOK;
    act(() => hubs.latest().emit('cook_changed', makeCookChanged(CUT_COOK)));

    expect(await within(region).findByRole('button', { name: 'Acknowledge wrap' })).toBeTruthy();
    expect(within(region).getByText(`Reached ${formatDateTime(REACHED_AT)}`)).toBeTruthy();
    expect(region.querySelector('li.milestone[data-state="reached"]')).not.toBeNull();
    expect(requests()).toHaveLength(3);
    // The same connection carries on: the page was not reloaded.
    expect(hubs.createHub).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('cook-live-panel')).toBeTruthy();
  });

  it('shows the problem when acknowledging fails, keeps the button, and disables it while sending', async () => {
    const late = deferred<Response>();
    withRoute(CUT_COOK, 'POST', ackPath, () => late.promise);
    const region = await openPage();
    const button = within(region).getByRole('button', {
      name: 'Acknowledge wrap',
    }) as HTMLButtonElement;
    await userEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(true));

    late.resolve(
      jsonResponse(404, { error: 'NOT_FOUND', message: 'no milestone', requestId: 'r' })
    );

    expect(await within(region).findByText(/no milestone/)).toBeTruthy();
    expect(button.disabled).toBe(false);
  });

  it('shows a network failure as the problem, and clears it when a later Acknowledge works', async () => {
    let fail = true;
    withRoute(CUT_COOK, 'POST', ackPath, () => {
      if (fail) throw new TypeError('Failed to fetch');
      return jsonResponse(200, CUT_COOK);
    });
    const region = await openPage();
    await userEvent.click(within(region).getByRole('button', { name: 'Acknowledge wrap' }));
    expect(await within(region).findByText(/Failed to fetch/)).toBeTruthy();

    fail = false;
    await userEvent.click(within(region).getByRole('button', { name: 'Acknowledge wrap' }));
    await waitFor(() => expect(within(region).queryByText(/Failed to fetch/)).toBeNull());
  });

  it('#1048: an expired session on Acknowledge shows "Signing you in again…", not an error', async () => {
    const { requests } = withRoute(CUT_COOK, 'POST', ackPath, () => jsonResponse(200, CUT_COOK));
    const session = redirectingClient();
    renderPages('/cooks/cook-1', { client: session.client });
    const region = await screen.findByRole('region', { name: 'Cuts' });
    await within(region).findByRole('button', { name: 'Acknowledge wrap' });

    session.expire();
    await userEvent.click(within(region).getByRole('button', { name: 'Acknowledge wrap' }));

    expect((await within(region).findByRole('status')).textContent).toBe('Signing you in again…');
    expect(region.textContent).not.toContain('Redirecting to Microsoft');
    expect(region.querySelector('.problem')).toBeNull();
    expect(requests()).toHaveLength(0);
  });
});

describe('cook detail: Alarms (#296)', () => {
  const RAISED_AT = '2026-11-20T18:00:00.000Z';
  const ALARM_ID = `smokerOutOfRange:${RAISED_AT}`;
  const ACKNOWLEDGED_AT = '2026-11-20T18:01:00.000Z';
  const OPEN = {
    id: ALARM_ID,
    kind: 'smokerOutOfRange' as const,
    raisedAt: RAISED_AT,
    temperature: 300,
  };
  const ackPath = `/cooks/cook-1/alarms/${encodeURIComponent(ALARM_ID)}/acknowledge`;

  /** fakeApi, with POST {ackPath} answering `ack`. */
  function alarmApi(cook: Cook, ack: () => Response | Promise<Response>) {
    const { requests, fetchMock } = fakeApi(cook);
    const others = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input: Request) => {
      const recorded = {
        method: input.method,
        url: input.url,
        headers: input.headers,
        body: undefined,
      };
      if (input.method === 'POST' && apiPath(recorded) === ackPath) {
        requests.push(recorded);
        return ack();
      }
      return others!(input);
    });
    return { requests };
  }

  it('shows an open Alarm prominently, and acknowledges it with the button', async () => {
    const { requests } = alarmApi({ ...COOK, alarms: [OPEN] }, () =>
      jsonResponse(200, { ...COOK, alarms: [{ ...OPEN, acknowledgedAt: ACKNOWLEDGED_AT }] })
    );
    renderPages('/cooks/cook-1');

    const alarm = await screen.findByRole('alert', { name: 'Alarm' });
    expect(alarm.textContent).toContain('Smoker out of Range');
    expect(alarm.textContent).toContain('300 °F');
    expect(alarm.textContent).toContain('target 225 °F');

    await userEvent.click(within(alarm).getByRole('button', { name: 'Acknowledge' }));

    await waitFor(() =>
      expect(screen.getByRole('alert', { name: 'Alarm' }).textContent).toContain(
        `Acknowledged ${formatDateTime(ACKNOWLEDGED_AT)}`
      )
    );
    expect(requests.filter(r => apiPath(r) === ackPath)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();
  });

  it('#1048: an expired session on Acknowledge shows "Signing you in again…", not an error', async () => {
    const { requests } = alarmApi({ ...COOK, alarms: [OPEN] }, () =>
      jsonResponse(200, { ...COOK, alarms: [{ ...OPEN, acknowledgedAt: ACKNOWLEDGED_AT }] })
    );
    const session = redirectingClient();
    renderPages('/cooks/cook-1', { client: session.client });
    const alarm = await screen.findByRole('alert', { name: 'Alarm' });

    session.expire();
    await userEvent.click(within(alarm).getByRole('button', { name: 'Acknowledge' }));

    expect((await within(alarm).findByRole('status')).textContent).toBe('Signing you in again…');
    expect(alarm.textContent).not.toContain('Redirecting to Microsoft');
    expect(alarm.querySelector('.problem')).toBeNull();
    expect(requests.filter(r => apiPath(r) === ackPath)).toHaveLength(0);
  });

  it("still offers Acknowledge, naming no temperature, when the Device's unit cannot be read (#649)", async () => {
    fakeApi({ ...COOK, alarms: [OPEN] }, undefined, BRISKET_BOX, () =>
      jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'down', requestId: 'r' })
    );
    renderPages('/cooks/cook-1');

    const alarm = await screen.findByRole('alert', { name: 'Alarm' });
    expect(alarm.textContent).toContain('Smoker out of Range');
    expect(alarm.textContent).not.toMatch(/°|target|—/);
    expect(within(alarm).getByRole('button', { name: 'Acknowledge' })).toBeTruthy();
  });

  it('names the Cut and its Food Port on a Food Probe Lost Alarm (#298)', async () => {
    const lost = {
      id: `foodProbeLost:2:${RAISED_AT}`,
      kind: 'foodProbeLost' as const,
      raisedAt: RAISED_AT,
      foodPort: 2 as const,
      cutId: 'cut-butt',
    };
    const gone = {
      ...lost,
      id: `foodProbeLost:3:${RAISED_AT}`,
      foodPort: 3 as const,
      cutId: 'cut-old',
    };
    const cuts = [
      { id: 'cut-butt', name: 'Pork butt', meatType: 'pork', foodPort: 2 as const, milestones: [] },
    ];
    alarmApi({ ...COOK, cuts, alarms: [lost, gone] }, () => jsonResponse(500, {}));
    renderPages('/cooks/cook-1');

    await screen.findAllByRole('alert', { name: 'Alarm' });
    const [first, second] = screen.getAllByRole('alert', { name: 'Alarm' });
    expect(first.textContent).toContain('Food Probe Lost for Pork butt on Food Port 2');
    expect(first.textContent).toContain(`since ${formatDateTime(RAISED_AT)}`);
    expect(first.textContent).not.toContain('°');
    expect(second.textContent).toContain('Food Probe Lost on Food Port 3');
    expect(within(first).getByRole('button', { name: 'Acknowledge' })).toBeTruthy();
  });

  it('says the Device is silent on a Device Silent Alarm (#297)', async () => {
    const silent = {
      id: `deviceSilent:${RAISED_AT}`,
      kind: 'deviceSilent' as const,
      raisedAt: RAISED_AT,
    };
    alarmApi({ ...COOK, alarms: [silent] }, () => jsonResponse(500, {}));
    renderPages('/cooks/cook-1');

    const alarm = await screen.findByRole('alert', { name: 'Alarm' });
    expect(alarm.textContent).toContain(
      `Device Silent: not Live for 2 minutes, since ${formatDateTime(RAISED_AT)}`
    );
    expect(alarm.textContent).not.toMatch(/°|Smoker/);
    expect(within(alarm).getByRole('button', { name: 'Acknowledge' })).toBeTruthy();
  });

  it('shows the problem when acknowledging fails, and keeps the button', async () => {
    alarmApi({ ...COOK, alarms: [OPEN] }, () =>
      jsonResponse(409, { error: 'COOK_NOT_ACTIVE', message: 'not running', requestId: 'r' })
    );
    renderPages('/cooks/cook-1');

    const alarm = await screen.findByRole('alert', { name: 'Alarm' });
    await userEvent.click(within(alarm).getByRole('button', { name: 'Acknowledge' }));

    await waitFor(() => expect(alarm.textContent).toContain('This cook has ended'));
    expect(within(alarm).getByRole('button', { name: 'Acknowledge' })).toBeTruthy();
  });

  it('disables the button while acknowledging, and enables it again after a failure', async () => {
    let answer: (response: Response) => void = () => undefined;
    alarmApi(
      { ...COOK, alarms: [OPEN] },
      () => new Promise<Response>(resolve => (answer = resolve))
    );
    renderPages('/cooks/cook-1');

    const alarm = await screen.findByRole('alert', { name: 'Alarm' });
    const button = within(alarm).getByRole('button', { name: 'Acknowledge' }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await userEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(true));

    answer(
      jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'try later', requestId: 'r' })
    );

    await waitFor(() => expect(alarm.textContent).toContain('try later'));
    expect(button.disabled).toBe(false);
  });

  it('clears an earlier problem when a later Acknowledge succeeds', async () => {
    let fail = true;
    alarmApi({ ...COOK, alarms: [OPEN] }, () =>
      fail
        ? jsonResponse(409, { error: 'COOK_NOT_ACTIVE', message: 'not running', requestId: 'r' })
        : jsonResponse(200, { ...COOK, alarms: [{ ...OPEN, acknowledgedAt: ACKNOWLEDGED_AT }] })
    );
    renderPages('/cooks/cook-1');

    const alarm = await screen.findByRole('alert', { name: 'Alarm' });
    await userEvent.click(within(alarm).getByRole('button', { name: 'Acknowledge' }));
    await waitFor(() => expect(alarm.textContent).toContain('This cook has ended'));

    fail = false;
    await userEvent.click(within(alarm).getByRole('button', { name: 'Acknowledge' }));

    await waitFor(() => expect(alarm.textContent).toContain('Acknowledged'));
    expect(alarm.textContent).not.toContain('This cook has ended');
  });

  it('shows a network failure as the problem', async () => {
    alarmApi({ ...COOK, alarms: [OPEN] }, () => {
      throw new TypeError('Failed to fetch');
    });
    renderPages('/cooks/cook-1');

    const alarm = await screen.findByRole('alert', { name: 'Alarm' });
    await userEvent.click(within(alarm).getByRole('button', { name: 'Acknowledge' }));

    await waitFor(() => expect(alarm.textContent).toContain('Failed to fetch'));
  });

  it('leaves the target out for a cook with no Smoker Target', async () => {
    fakeApi({ ...COOK, smokerTarget: undefined, alarms: [OPEN] });
    renderPages('/cooks/cook-1');

    const alarm = await screen.findByRole('alert', { name: 'Alarm' });
    expect(alarm.querySelector('p')?.textContent).toBe(
      `Smoker out of Range at 300 °F, since ${formatDateTime(RAISED_AT)}`
    );
  });

  it('leaves the reading out of a Smoker out of Range Alarm that has no temperature (#298)', async () => {
    const { temperature: _none, ...noTemperature } = OPEN;
    fakeApi({ ...COOK, alarms: [noTemperature] });
    renderPages('/cooks/cook-1');

    const alarm = await screen.findByRole('alert', { name: 'Alarm' });
    expect(alarm.querySelector('p')?.textContent).toBe(
      `Smoker out of Range (target 225 °F), since ${formatDateTime(RAISED_AT)}`
    );
  });

  it('shows nothing for a cleared Alarm', async () => {
    fakeApi({ ...COOK, alarms: [{ ...OPEN, clearedAt: '2026-11-20T18:05:00.000Z' }] });
    renderPages('/cooks/cook-1');

    expect(await screen.findByRole('heading', { name: 'Saturday brisket' })).toBeTruthy();
    expect(screen.queryByRole('alert', { name: 'Alarm' })).toBeNull();
  });
});

describe('cook detail: a problem, and another cook loading', () => {
  const FIRST = makeCook({
    id: 'cook-1',
    name: 'Saturday brisket',
    status: 'completed',
    endTime: STOPPED_AT,
  });
  const SECOND = makeCook({
    id: 'cook-2',
    name: 'Pork butt',
    status: 'completed',
    endTime: STOPPED_AT,
  });

  /** A button the test clicks to open another cook in the same page, as a URL change does. */
  function OpenCook({ id }: { id: string }) {
    const navigate = useNavigate();
    return (
      <button type="button" onClick={() => navigate(`/cooks/${id}`)}>
        Open {id}
      </button>
    );
  }

  /** /cooks/cook-1, with a button that opens /cooks/cook-2 without leaving the page's route. */
  function renderFirstCook(client: ApiClient) {
    render(
      <ApiProvider client={client}>
        <HubFactoryProvider createHub={createFakeHubs().createHub}>
          <MemoryRouter initialEntries={['/cooks/cook-1']}>
            <AppRoutes />
            <OpenCook id="cook-2" />
          </MemoryRouter>
        </HubFactoryProvider>
      </ApiProvider>
    );
  }

  /** GET /devices, the two cooks (`answer` decides each) and their charts (none). */
  function fakeCooks(answer: (id: string) => Response | Promise<Response>) {
    return installFetch(req => {
      const path = apiPath(req);
      if (path === '/devices') return jsonResponse(200, { devices: [BRISKET_BOX] });
      const cook = /^\/cooks\/([^/]+)$/.exec(path);
      if (req.method === 'GET' && cook) return answer(cook[1]);
      if (req.method === 'GET' && path.endsWith('/chart')) {
        // The page's chart (src/cooks/cook-chart.spec.tsx tests it): not drawn here.
        return jsonResponse(404, { error: 'NOT_FOUND', message: 'Cook not found' });
      }
      return jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'unexpected' });
    });
  }

  it('shows the problem, not "not found", when the cook answers with another error', async () => {
    fakeCooks(() =>
      jsonResponse(500, {
        error: 'INTERNAL_SERVER_ERROR',
        message: 'Cosmos is having a day',
        requestId: 'req-500',
      })
    );
    renderFirstCook(createTestClient());
    expect((await screen.findByRole('alert')).textContent).toContain('Cosmos is having a day');
    expect(screen.queryByText('This cook was not found')).toBeNull();
  });

  it('shows the problem when the cook cannot be fetched at all', async () => {
    fakeCooks(() => Promise.reject(new TypeError('Failed to fetch')));
    renderFirstCook(createTestClient());
    expect((await screen.findByRole('alert')).textContent).toContain('Failed to fetch');
  });

  it('shows "Loading cook…" while another cook loads, not the cook it showed before', async () => {
    const second = deferred<Response>();
    fakeCooks(id => (id === 'cook-1' ? jsonResponse(200, FIRST) : second.promise));
    renderFirstCook(createTestClient());
    await screen.findByRole('heading', { name: 'Saturday brisket' });

    await userEvent.click(screen.getByRole('button', { name: 'Open cook-2' }));
    expect(screen.getByText('Loading cook…')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Saturday brisket' })).toBeNull();

    second.resolve(jsonResponse(200, SECOND));
    expect(await screen.findByRole('heading', { name: 'Pork butt' })).toBeTruthy();
  });
});
