import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { ApiProvider } from '../api/api-context';
import type { ApiClient, Cook, Cut, Device, Milestone } from '../api/client';
import { AppRoutes } from '../app/app';
import { HubFactoryProvider } from '../live/hub-context';
import {
  BRISKET_BOX,
  OFFSET,
  apiPath,
  createFakeHubs,
  deferred,
  installFetch,
  jsonResponse,
  makeCook,
  trackGets,
  type RecordedRequest,
} from '../test/fakes';
import { afterAnswer, createTestClient, renderPages } from '../test/render';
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
    // The live panel's calls (src/live/live-panel.spec.tsx tests the panel).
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
    'a %s Cook has no Change cuts and no Acknowledge',
    async status => {
      fakeApi({ ...CUTS_COOK, status, endTime: STOPPED_AT });
      renderPages('/cooks/cook-1');
      await screen.findByRole('heading', { name: 'Saturday brisket' });
      const region = screen.getByRole('region', { name: 'Cuts' });
      expect(within(region).getByText(/^Reached/)).toBeTruthy();
      expect(within(region).queryByRole('button')).toBeNull();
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

describe('cook detail: Change cuts and Acknowledge a Milestone (#624)', () => {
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
  const CUT_COOK: Cook = { ...COOK, cuts: [FLAT] };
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
    fetchMock.mockImplementation(async (input: Request) => {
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

  it("opens the start form's Cuts editor filled with the Cook's Cuts, and Cancel leaves them as they were", async () => {
    withRoute(CUT_COOK, 'PUT', targetsPath, () => jsonResponse(500, {}));
    const region = await openPage();

    await userEvent.click(within(region).getByRole('button', { name: 'Change cuts' }));

    const form = within(region).getByRole('form', { name: 'Change cuts' });
    const cut = within(form).getByRole('group', { name: 'Cut 1' });
    expect((within(cut).getByLabelText('Name') as HTMLInputElement).value).toBe('Brisket flat');
    expect((within(cut).getByLabelText('Kind of meat') as HTMLInputElement).value).toBe('brisket');
    expect((within(cut).getByLabelText(/Weight/) as HTMLInputElement).value).toBe('12.5');
    expect((within(cut).getByLabelText('Food Port') as HTMLSelectElement).value).toBe('1');
    const first = within(cut).getByRole('group', { name: 'Milestone 1' });
    expect((within(first).getByLabelText('Temperature (°F)') as HTMLInputElement).value).toBe(
      '165'
    );
    expect((within(first).getByLabelText('Action') as HTMLInputElement).value).toBe('wrap');
    expect((within(first).getByLabelText(/Smoker target/) as HTMLInputElement).value).toBe('275');
    // The same editor as the start form: Add cut, Add milestone, Remove.
    expect(within(form).getByRole('button', { name: 'Add cut' })).toBeTruthy();
    expect(within(cut).getByRole('button', { name: 'Add milestone' })).toBeTruthy();

    await userEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    expect(within(region).queryByRole('form')).toBeNull();
    expect(within(region).getByRole('listitem', { name: 'Food 1: Brisket flat' })).toBeTruthy();
  });

  it('saves every Cut with PUT targets, keeps the Smoker Target, and shows the Cook the API returns', async () => {
    const { requests } = withRoute(CUT_COOK, 'PUT', targetsPath, () =>
      jsonResponse(200, {
        ...CUT_COOK,
        cuts: [
          { ...FLAT, name: 'Whole brisket' },
          { id: 'x', name: 'Butt', meatType: 'pork', foodPort: 2, milestones: [] },
        ],
      })
    );
    const region = await openPage();
    await userEvent.click(within(region).getByRole('button', { name: 'Change cuts' }));
    const form = within(region).getByRole('form', { name: 'Change cuts' });
    const name = within(within(form).getByRole('group', { name: 'Cut 1' })).getByLabelText('Name');
    await userEvent.clear(name);
    await userEvent.type(name, 'Whole brisket');
    await userEvent.click(within(form).getByRole('button', { name: 'Add cut' }));
    const added = within(form).getByRole('group', { name: 'Cut 2' });
    await userEvent.type(within(added).getByLabelText('Name'), 'Butt');
    await userEvent.type(within(added).getByLabelText('Kind of meat'), 'pork');
    await userEvent.click(within(form).getByRole('button', { name: 'Save cuts' }));

    await waitFor(() => expect(within(region).queryByRole('form')).toBeNull());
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
          foodPort: 1,
          milestones: [
            { id: 'm-wrap', temperature: 165, action: 'wrap', smokerTarget: 275 },
            { id: 'm-pull', temperature: 203, action: 'pull' },
          ],
        },
        { id: body.cuts[1].id, name: 'Butt', meatType: 'pork', foodPort: 2, milestones: [] },
      ],
    });
    expect(
      within(region)
        .getAllByRole('listitem', { name: /^Food \d/ })
        .map(cut => cut.getAttribute('aria-label'))
    ).toEqual(['Food 1: Whole brisket', 'Food 2: Butt']);
  });

  it('removing every Cut sends cuts: []', async () => {
    const { requests } = withRoute(CUT_COOK, 'PUT', targetsPath, () =>
      jsonResponse(200, { ...CUT_COOK, cuts: [] })
    );
    const region = await openPage();
    await userEvent.click(within(region).getByRole('button', { name: 'Change cuts' }));
    await userEvent.click(within(region).getByRole('button', { name: 'Remove cut 1' }));
    await userEvent.click(within(region).getByRole('button', { name: 'Save cuts' }));

    await waitFor(() => expect(within(region).getByText('No cuts.')).toBeTruthy());
    expect(requests()[0].body).toEqual({ smokerTarget: 225, cuts: [] });
  });

  it('checks the Cut rules before sending', async () => {
    const { requests } = withRoute(CUT_COOK, 'PUT', targetsPath, () => jsonResponse(500, {}));
    const region = await openPage();
    await userEvent.click(within(region).getByRole('button', { name: 'Change cuts' }));
    const cut = within(region).getByRole('group', { name: 'Cut 1' });
    await userEvent.clear(within(cut).getByLabelText('Kind of meat'));
    await userEvent.click(within(region).getByRole('button', { name: 'Save cuts' }));

    expect(within(cut).getByText('Kind of meat is required.')).toBeTruthy();
    expect(requests()).toHaveLength(0);
  });

  it("shows the API's 400 about a Cut next to its field", async () => {
    withRoute(CUT_COOK, 'PUT', targetsPath, () =>
      jsonResponse(400, {
        error: 'VALIDATION_ERROR',
        message: 'cuts: Each Milestone needs an action',
        requestId: 'r',
      })
    );
    const region = await openPage();
    await userEvent.click(within(region).getByRole('button', { name: 'Change cuts' }));
    await userEvent.click(within(region).getByRole('button', { name: 'Save cuts' }));

    const first = within(region).getByRole('group', { name: 'Milestone 1' });
    expect(await within(first).findByText('cuts: Each Milestone needs an action')).toBeTruthy();
    expect(within(region).getByRole('form', { name: 'Change cuts' })).toBeTruthy();
  });

  it('shows another failure as the problem, keeping the form, and disables Save while saving', async () => {
    const late = deferred<Response>();
    withRoute(CUT_COOK, 'PUT', targetsPath, () => late.promise);
    const region = await openPage();
    await userEvent.click(within(region).getByRole('button', { name: 'Change cuts' }));
    await userEvent.click(within(region).getByRole('button', { name: 'Save cuts' }));
    const saving = within(region).getByRole('button', { name: 'Saving…' }) as HTMLButtonElement;
    expect(saving.disabled).toBe(true);

    late.resolve(
      jsonResponse(409, { error: 'COOK_NOT_ACTIVE', message: 'not running', requestId: 'r' })
    );

    expect(await within(region).findByText(/not running/)).toBeTruthy();
    const save = within(region).getByRole('button', { name: 'Save cuts' }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
  });

  it('takes the Smoker Target and the stored Milestones from the Cook as it is at Save, not as it loaded', async () => {
    // fakeApi answers GET /cooks/cook-1 with this object as it is at each call.
    const live: Cook = structuredClone(CUT_COOK);
    const { requests } = withRoute(live, 'PUT', targetsPath, () => jsonResponse(200, live));
    const region = await openPage();
    await userEvent.click(within(region).getByRole('button', { name: 'Change cuts' }));
    // Meanwhile the iPhone acknowledges a Milestone that sets 275 °F, and the
    // pull Milestone's temperature is now stored as 203.04.
    live.smokerTarget = 275;
    live.cuts![0].milestones[1].temperature = 203.04;
    await userEvent.click(within(region).getByRole('button', { name: 'Save cuts' }));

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
    const region = await openPage();
    await userEvent.click(within(region).getByRole('button', { name: 'Change cuts' }));
    failReads = true;
    await userEvent.click(within(region).getByRole('button', { name: 'Save cuts' }));

    expect((await within(region).findByRole('alert')).textContent).toMatch(/cosmos down/);
    expect(reads.requests().length).toBeGreaterThan(1);
    expect(reads.all().filter(r => r.method === 'PUT')).toHaveLength(0);
    expect(within(region).getByRole('form', { name: 'Change cuts' })).toBeTruthy();
  });

  it('shows a network failure as the problem, keeping the form', async () => {
    withRoute(CUT_COOK, 'PUT', targetsPath, () => Promise.reject(new TypeError('Failed to fetch')));
    const region = await openPage();
    await userEvent.click(within(region).getByRole('button', { name: 'Change cuts' }));
    await userEvent.click(within(region).getByRole('button', { name: 'Save cuts' }));

    expect((await within(region).findByRole('alert')).textContent).toMatch(/Failed to fetch/);
    expect(within(region).getByRole('form', { name: 'Change cuts' })).toBeTruthy();
  });

  it('a second Save clears the first one’s problem', async () => {
    const message = 'cuts: Each Milestone needs an action';
    let answers = 0;
    withRoute(CUT_COOK, 'PUT', targetsPath, () =>
      answers++ === 0
        ? jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'boom', requestId: 'r' })
        : jsonResponse(400, { error: 'VALIDATION_ERROR', message, requestId: 'r' })
    );
    const region = await openPage();
    await userEvent.click(within(region).getByRole('button', { name: 'Change cuts' }));
    await userEvent.click(within(region).getByRole('button', { name: 'Save cuts' }));
    expect((await within(region).findByRole('alert')).textContent).toMatch(/boom/);

    await userEvent.click(within(region).getByRole('button', { name: 'Save cuts' }));

    const first = within(region).getByRole('group', { name: 'Milestone 1' });
    expect(await within(first).findByText(message)).toBeTruthy();
    expect(within(region).queryByRole('alert')).toBeNull();
  });

  it.each([
    [422, 'VALIDATION_ERROR'],
    [400, 'BAD_REQUEST'],
  ])('shows a %i %s that names a field as the problem, not on the field', async (status, code) => {
    const message = 'cuts: Each Milestone needs an action';
    withRoute(CUT_COOK, 'PUT', targetsPath, () =>
      jsonResponse(status, { error: code, message, requestId: 'r' })
    );
    const region = await openPage();
    await userEvent.click(within(region).getByRole('button', { name: 'Change cuts' }));
    await userEvent.click(within(region).getByRole('button', { name: 'Save cuts' }));

    expect((await within(region).findByRole('alert')).textContent).toMatch(message);
    const first = within(region).getByRole('group', { name: 'Milestone 1' });
    expect(within(first).queryByText(message)).toBeNull();
  });

  it('Save cuts stays on the page: the form submit does not navigate', async () => {
    withRoute(CUT_COOK, 'PUT', targetsPath, () => jsonResponse(200, CUT_COOK));
    const region = await openPage();
    await userEvent.click(within(region).getByRole('button', { name: 'Change cuts' }));
    const form = within(region).getByRole('form', { name: 'Change cuts' });

    // fireEvent returns false when the handler prevented the default.
    expect(fireEvent.submit(form)).toBe(false);
    await waitFor(() => expect(within(region).queryByRole('form')).toBeNull());
  });

  it("edits a celsius device's Cuts in °C and sends an untouched temperature as stored", async () => {
    const odd: Cook = {
      ...CUT_COOK,
      cuts: [{ ...FLAT, milestones: [{ ...WRAP, temperature: 165.3 }] }],
    };
    const { requests } = withRoute(odd, 'PUT', targetsPath, () => jsonResponse(200, odd), {
      ...BRISKET_BOX,
      configuration: { temperatureUnit: 'celsius' },
    });
    const region = await openPage();
    await userEvent.click(within(region).getByRole('button', { name: 'Change cuts' }));
    const first = within(region).getByRole('group', { name: 'Milestone 1' });
    expect((within(first).getByLabelText('Temperature (°C)') as HTMLInputElement).value).toBe(
      '74.1'
    );
    await userEvent.click(within(region).getByRole('button', { name: 'Save cuts' }));

    await waitFor(() => expect(requests()).toHaveLength(1));
    const body = requests()[0].body as { cuts: { milestones: unknown[] }[] };
    expect(body.cuts[0].milestones).toEqual([
      { id: 'm-wrap', temperature: 165.3, action: 'wrap', smokerTarget: 275 },
    ]);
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
    expect(within(region).queryByRole('button', { name: /^Acknowledge/ })).toBeNull();
    const envelope = {
      type: 'cook_changed' as const,
      timestamp: REACHED_AT,
      messageId: '0b5d8a43-8d9b-4f4f-9d3e-2b1d7a1f0c11',
      deviceId: BRISKET_BOX.id,
      userId: COOK.userId,
      correlation: { id: 'targets-inv' },
    };

    // Another cook's change reads nothing.
    act(() =>
      hubs.latest().emit('cook_changed', {
        ...envelope,
        cookId: 'cook-2',
        payload: { ...CUT_COOK, id: 'cook-2' },
      })
    );
    expect(requests()).toHaveLength(1);

    // The Milestone rule reached Wrap: the page reads the cook again.
    stored = CUT_COOK;
    act(() =>
      hubs.latest().emit('cook_changed', { ...envelope, cookId: 'cook-1', payload: CUT_COOK })
    );

    expect(
      await within(region).findByRole('button', { name: 'Acknowledge wrap' })
    ).toBeTruthy();
    expect(within(region).getByText(`Reached ${formatDateTime(REACHED_AT)}`)).toBeTruthy();
    expect(region.querySelector('li.milestone[data-state="reached"]')).not.toBeNull();
    expect(requests()).toHaveLength(2);
    // The same connection carries on: the page was not reloaded.
    expect(hubs.createHub).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('cook-live-panel')).toBeTruthy();
  });

  it('#734: when the read after cook_changed fails, shows the cook the push carried', async () => {
    let fail = false;
    withRoute({ ...CUT_COOK, cuts: [] }, 'GET', '/cooks/cook-1', () =>
      fail ? jsonResponse(500, {}) : jsonResponse(200, { ...CUT_COOK, cuts: [] })
    );
    const hubs = createFakeHubs();
    renderPages('/cooks/cook-1', { createHub: hubs.createHub });
    await screen.findByRole('heading', { name: 'Saturday brisket' });
    await waitFor(() => expect(hubs.hubs).toHaveLength(1));

    fail = true;
    act(() =>
      hubs.latest().emit('cook_changed', {
        type: 'cook_changed',
        timestamp: REACHED_AT,
        messageId: '0b5d8a43-8d9b-4f4f-9d3e-2b1d7a1f0c12',
        deviceId: BRISKET_BOX.id,
        userId: COOK.userId,
        cookId: 'cook-1',
        correlation: { id: 'targets-inv' },
        payload: CUT_COOK,
      })
    );

    expect(await screen.findByRole('button', { name: 'Acknowledge wrap' })).toBeTruthy();
  });

  it("#734: a cook_changed read that answers after cook_stopped's does not bring the stopped cook back", async () => {
    const completed: Cook = { ...CUT_COOK, status: 'completed', endTime: REACHED_AT };
    const slow = deferred<Response>();
    const answers: (() => Response | Promise<Response>)[] = [
      () => jsonResponse(200, CUT_COOK),
      () => slow.promise,
      () => jsonResponse(200, completed),
    ];
    withRoute(CUT_COOK, 'GET', '/cooks/cook-1', () =>
      (answers.shift() ?? (() => jsonResponse(500, {})))()
    );
    const hubs = createFakeHubs();
    renderPages('/cooks/cook-1', { createHub: hubs.createHub });
    await screen.findByRole('heading', { name: 'Saturday brisket' });
    await waitFor(() => expect(hubs.hubs).toHaveLength(1));
    const hub = hubs.latest();
    const envelope = {
      timestamp: REACHED_AT,
      messageId: '0b5d8a43-8d9b-4f4f-9d3e-2b1d7a1f0c13',
      deviceId: BRISKET_BOX.id,
      userId: COOK.userId,
      correlation: { id: 'targets-inv' },
    };

    act(() =>
      hub.emit('cook_changed', {
        ...envelope,
        type: 'cook_changed',
        cookId: 'cook-1',
        payload: CUT_COOK,
      })
    );
    act(() => hub.emit('cook_stopped', { ...envelope, type: 'cook_stopped', payload: completed }));
    await waitFor(() => expect(field('Status')).toBe('completed'));

    await act(async () => {
      slow.resolve(jsonResponse(200, CUT_COOK));
      await slow.promise;
    });
    expect(field('Status')).toBe('completed');
    expect(answers).toHaveLength(0);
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
      `Device Silent: no Reading for 2 minutes, since ${formatDateTime(RAISED_AT)}`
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

    await waitFor(() => expect(alarm.textContent).toContain('not running'));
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
    await waitFor(() => expect(alarm.textContent).toContain('not running'));

    fail = false;
    await userEvent.click(within(alarm).getByRole('button', { name: 'Acknowledge' }));

    await waitFor(() => expect(alarm.textContent).toContain('Acknowledged'));
    expect(alarm.textContent).not.toContain('not running');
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

describe('cook detail: an answer for a cook the user has left', () => {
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

  it('a cook that answers after the user opened another never replaces it', async () => {
    const first = deferred<Response>();
    fakeCooks(id => (id === 'cook-1' ? first.promise : jsonResponse(200, SECOND)));
    const { client, gets } = trackGets(createTestClient());
    renderFirstCook(client);
    expect(screen.getByText('Loading cook…')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Open cook-2' }));
    await screen.findByRole('heading', { name: 'Pork butt' });

    first.resolve(jsonResponse(200, FIRST));
    await afterAnswer(gets('/cooks/{cookId}')[0]);
    expect(screen.getByRole('heading', { name: 'Pork butt' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Saturday brisket' })).toBeNull();
  });

  it('a cook that fails after the user opened another shows no problem', async () => {
    const first = deferred<Response>();
    fakeCooks(id => (id === 'cook-1' ? first.promise : jsonResponse(200, SECOND)));
    const { client, gets } = trackGets(createTestClient());
    renderFirstCook(client);

    await userEvent.click(screen.getByRole('button', { name: 'Open cook-2' }));
    await screen.findByRole('heading', { name: 'Pork butt' });

    first.reject(new TypeError('Failed to fetch'));
    await afterAnswer(gets('/cooks/{cookId}')[0]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Pork butt' })).toBeTruthy();
  });
});
