import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Cook, Device } from '../api/client';
import {
  BRISKET_BOX,
  OFFSET,
  apiPath,
  deferred,
  installFetch,
  jsonResponse,
  makeCook,
  type RecordedRequest,
} from '../test/fakes';
import { accessibleDescription } from '../test/a11y';
import { renderPages } from '../test/render';
import { ACTIVE_COOKS_INCOMPLETE } from '../devices/devices-page';
import { START_COOK_BLOCKED } from './start-cook-entry';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const PIT: Device = {
  ...BRISKET_BOX,
  id: 'pit-2',
  name: 'Pit',
  connection: { state: 'disconnected', lastActivityAt: '2026-11-20T10:00:00Z' },
};

/**
 * A fake API for the Cooks page: `devices` from GET /devices, `activeCooks`
 * from GET /cooks?status=active (the route's status filter), an empty cooks
 * list otherwise, and POST /cooks answered by `startCook`. As the API's
 * POST /cooks does, a start on a device `activeCooks` lists answers 409
 * COOK_ALREADY_ACTIVE with that cook's id. GET /cooks/{id} echoes the cook the
 * last start created, so the detail page renders after navigating.
 */
function fakeApi({
  devices = () => jsonResponse(200, { devices: [BRISKET_BOX, OFFSET] }),
  activeCooks = () => jsonResponse(200, { cooks: [], limit: 100, hasMore: false }),
  startCook = () => jsonResponse(201, {}),
}: {
  devices?: () => Response | Promise<Response>;
  activeCooks?: () => Response | Promise<Response>;
  startCook?: () => Response;
} = {}) {
  let started: Cook | undefined;
  return installFetch(async req => {
    const path = apiPath(req);
    const query = new URL(req.url).searchParams;
    if (req.method === 'GET' && path === '/devices') return devices();
    if (req.method === 'GET' && path.startsWith('/cooks?') && query.get('status') === 'active') {
      return activeCooks();
    }
    if (req.method === 'GET' && path.startsWith('/cooks?')) {
      return jsonResponse(200, { cooks: [], limit: 20, hasMore: false });
    }
    if (req.method === 'POST' && path === '/cooks') {
      const active = await activeCooks();
      const busy = active.ok
        ? ((await active.json()) as { cooks: Cook[] }).cooks.find(
            cook => cook.deviceId === (req.body as Cook).deviceId
          )
        : undefined;
      if (busy) {
        return jsonResponse(409, {
          error: 'COOK_ALREADY_ACTIVE',
          message: 'This device already has an active cook. Stop it before starting another.',
          requestId: 'req-busy',
          activeCookId: busy.id,
        });
      }
      const answer = startCook();
      if (answer.status !== 201) return answer;
      started = makeCook({ ...(req.body as Cook), status: 'active' });
      return jsonResponse(201, started);
    }
    if (req.method === 'GET' && started && path === `/cooks/${started.id}`) {
      return jsonResponse(200, started);
    }
    return jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'unexpected' });
  });
}

const devicesAre =
  (...devices: Device[]) =>
  () =>
    jsonResponse(200, { devices });
const cooking =
  (...cooks: Cook[]) =>
  () =>
    jsonResponse(200, { cooks, limit: 100, hasMore: false });

function posts(requests: RecordedRequest[]) {
  return requests.filter(r => r.method === 'POST');
}

function startButton() {
  return screen.getByRole('button', { name: 'Start a cook' }) as HTMLButtonElement;
}

async function openForm() {
  await waitFor(() => expect(startButton().disabled).toBe(false));
  await userEvent.click(startButton());
  return screen.getByRole('form', { name: 'Start a cook' });
}

function optionTexts(form: HTMLElement) {
  return within(within(form).getByLabelText('Device'))
    .getAllByRole('option')
    .map(option => option.textContent);
}

describe('start a cook from the Cooks page', () => {
  it('lists only the devices without an active cook, marks an Offline one, and starts on the chosen device', async () => {
    const { requests } = fakeApi({
      devices: devicesAre(BRISKET_BOX, OFFSET, PIT),
      activeCooks: cooking(makeCook({ deviceId: BRISKET_BOX.id })),
    });
    renderPages('/cooks');

    const form = await openForm();
    expect(optionTexts(form)).toEqual(['Choose a device', 'Offset', 'Pit (Offline)']);
    expect((within(form).getByLabelText('Device') as HTMLSelectElement).value).toBe('');

    await userEvent.selectOptions(within(form).getByLabelText('Device'), PIT.id);
    await userEvent.type(within(form).getByLabelText(/^Name/), 'Overnight brisket');
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    await waitFor(() => expect(posts(requests)).toHaveLength(1));
    const body = posts(requests)[0].body as { id: string };
    expect(body).toEqual({
      id: expect.stringMatching(UUID),
      deviceId: PIT.id,
      name: 'Overnight brisket',
    });
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe(`/cooks/${body.id}`)
    );
    expect(await screen.findByRole('heading', { name: 'Overnight brisket' })).toBeTruthy();
  });

  it("takes temperatures in the chosen device's unit (#623)", async () => {
    const celsius: Device = { ...OFFSET, configuration: { temperatureUnit: 'celsius' } };
    fakeApi({ devices: devicesAre(BRISKET_BOX, celsius) });
    renderPages('/cooks');

    const form = await openForm();
    const picker = within(form).getByLabelText('Device');
    await userEvent.selectOptions(picker, celsius.id);
    expect(within(form).getByLabelText(/^Smoker target \(°C\)/)).toBeTruthy();
    await userEvent.selectOptions(picker, BRISKET_BOX.id);
    expect(within(form).getByLabelText(/^Smoker target \(°F\)/)).toBeTruthy();
  });

  it('asks for no temperature until a device, and so its unit, is chosen (#649)', async () => {
    const celsius: Device = { ...OFFSET, configuration: { temperatureUnit: 'celsius' } };
    fakeApi({ devices: devicesAre(BRISKET_BOX, celsius) });
    renderPages('/cooks');

    const form = await openForm();
    expect(within(form).getByText('Choose a Device to set temperatures.')).toBeTruthy();
    expect(within(form).queryByLabelText(/^Smoker target/)).toBeNull();
    expect(within(form).queryByRole('button', { name: 'Add cut' })).toBeNull();
    expect(form.textContent).not.toMatch(/°[FC]/);

    await userEvent.selectOptions(within(form).getByLabelText('Device'), celsius.id);
    expect(within(form).getByLabelText(/^Smoker target \(°C\)/)).toBeTruthy();
    expect(within(form).queryByText('Choose a Device to set temperatures.')).toBeNull();
    expect(form.textContent).not.toContain('°F');
  });

  it('asks for a Device and checks the Name when started with no device chosen (#649)', async () => {
    const celsius: Device = { ...OFFSET, configuration: { temperatureUnit: 'celsius' } };
    const { requests } = fakeApi({ devices: devicesAre(BRISKET_BOX, celsius) });
    renderPages('/cooks');

    const form = await openForm();
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));
    expect(within(form).getByText('Name is required.')).toBeTruthy();
    expect(within(form).getByText('Choose a Device.')).toBeTruthy();
    expect(posts(requests)).toEqual([]);

    // Choosing the device clears its error; a field's own error still holds the form.
    await userEvent.selectOptions(within(form).getByLabelText(/^Device/), celsius.id);
    await userEvent.type(within(form).getByLabelText(/^Name/), 'Saturday brisket');
    const target = within(form).getByLabelText(/^Smoker target \(°C\) \(optional\)$/);
    await userEvent.type(target, 'hot');
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));
    expect(within(form).queryByText('Choose a Device.')).toBeNull();
    expect(target.getAttribute('aria-invalid')).toBe('true');
    expect(within(form).getByLabelText('Name').getAttribute('aria-invalid')).toBeNull();
    const errors = Array.from(form.querySelectorAll('.field-error'), e => e.textContent);
    expect(errors).toEqual([expect.stringMatching(/^Smoker target must be a number/)]);
    expect(posts(requests)).toEqual([]);
  });

  it('preselects the one free device', async () => {
    const { requests } = fakeApi({ activeCooks: cooking(makeCook({ deviceId: OFFSET.id })) });
    renderPages('/cooks');

    const form = await openForm();
    expect(optionTexts(form)).toEqual(['Brisket Box']);
    expect((within(form).getByLabelText('Device') as HTMLSelectElement).value).toBe(BRISKET_BOX.id);

    await userEvent.type(within(form).getByLabelText(/^Name/), 'Ribs');
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(posts(requests)).toHaveLength(1));
    expect((posts(requests)[0].body as { deviceId: string }).deviceId).toBe(BRISKET_BOX.id);
  });

  it('asks for a device before posting when none is chosen', async () => {
    const { requests } = fakeApi();
    renderPages('/cooks');

    const form = await openForm();
    const picker = within(form).getByLabelText('Device');
    expect(picker.getAttribute('aria-invalid')).toBeNull();
    expect(picker.getAttribute('aria-describedby')).toBeNull();

    await userEvent.type(within(form).getByLabelText(/^Name/), 'Ribs');
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    expect(accessibleDescription(picker)).toBe('Choose a Device.');
    expect(within(form).getByRole('combobox', { name: 'Device' })).toBe(picker);
    expect(picker.getAttribute('aria-invalid')).toBe('true');
    expect(posts(requests)).toHaveLength(0);
  });

  it('shows the API problem as the device-row form does, e.g. 409 COOK_ALREADY_ACTIVE', async () => {
    fakeApi({
      startCook: () =>
        jsonResponse(409, {
          error: 'COOK_ALREADY_ACTIVE',
          message: 'Device already has an active cook',
          requestId: 'req-409',
          activeCookId: 'cook-already-going',
        }),
    });
    renderPages('/cooks');

    const form = await openForm();
    await userEvent.selectOptions(within(form).getByLabelText('Device'), OFFSET.id);
    await userEvent.type(within(form).getByLabelText(/^Name/), 'Ribs');
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    const alert = await within(form).findByRole('alert');
    expect(alert.textContent).toContain('This device already has an active cook.');
    expect(
      within(alert).getByRole('link', { name: 'Open the active cook' }).getAttribute('href')
    ).toBe('/cooks/cook-already-going');
  });

  it('Cancel closes the form and brings the button back', async () => {
    fakeApi();
    renderPages('/cooks');

    const form = await openForm();
    await userEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('form', { name: 'Start a cook' })).toBeNull();
    expect(startButton().disabled).toBe(false);
  });

  it('offers every device when the active-cook lookup fails: the API refuses a busy one', async () => {
    fakeApi({
      activeCooks: () => jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'boom' }),
    });
    renderPages('/cooks');

    const form = await openForm();
    expect(optionTexts(form)).toEqual(['Choose a device', 'Brisket Box', 'Offset']);
  });

  it('offers every device when the active-cook lookup cannot reach the API', async () => {
    fakeApi({ activeCooks: () => Promise.reject(new TypeError('Failed to fetch')) });
    renderPages('/cooks');

    const form = await openForm();
    expect(optionTexts(form)).toEqual(['Choose a device', 'Brisket Box', 'Offset']);
  });

  it('offers every device when the API reports more active cooks than one page holds (Shared data: concurrent writes, every page)', async () => {
    const busy = makeCook({ id: 'cook-on-brisket-box', deviceId: BRISKET_BOX.id });
    const { requests } = fakeApi({
      activeCooks: () => jsonResponse(200, { cooks: [busy], limit: 100, hasMore: true }),
    });
    renderPages('/cooks');

    // A later page could list Offset as busy too, so the lookup counts as unread:
    // every device is offered and the API's 409 refuses the busy one.
    const form = await openForm();
    expect(optionTexts(form)).toEqual(['Choose a device', 'Brisket Box', 'Offset']);

    await userEvent.selectOptions(within(form).getByLabelText('Device'), BRISKET_BOX.id);
    await userEvent.type(within(form).getByLabelText(/^Name/), 'Ribs');
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    const alert = await within(form).findByRole('alert');
    expect(alert.textContent).toContain('This device already has an active cook.');
    expect(
      within(alert).getByRole('link', { name: 'Open the active cook' }).getAttribute('href')
    ).toBe(`/cooks/${busy.id}`);
    expect(posts(requests)).toHaveLength(1);
  });
});

/** The names of the Devices page rows that offer Start cook. */
function rowsOfferingStart(...devices: Device[]) {
  const rows = screen.getAllByRole('row');
  return devices
    .filter(device =>
      rows.some(
        row =>
          row.textContent?.includes(device.id) &&
          within(row).queryByRole('button', { name: 'Start cook' }) !== null
      )
    )
    .map(device => device.name);
}

describe('the Devices page and Start Cook agree on an incomplete list of Active Cooks (#904)', () => {
  const busy = makeCook({ id: 'cook-on-brisket-box', deviceId: BRISKET_BOX.id, name: 'Ribs' });
  const incomplete = () =>
    jsonResponse(200, { cooks: [busy], limit: 100, hasMore: true, continuationToken: 'n' });

  it('both offer every Device, since any may be busy', async () => {
    fakeApi({ activeCooks: incomplete });

    const devicesPage = renderPages('/');
    expect((await screen.findByText(ACTIVE_COOKS_INCOMPLETE)).getAttribute('role')).toBe('status');
    const offeredOnDevices = rowsOfferingStart(BRISKET_BOX, OFFSET);
    devicesPage.unmount();

    renderPages('/cooks');
    const form = await openForm();
    const offeredOnStart = optionTexts(form).slice(1);

    expect(offeredOnDevices).toEqual(['Brisket Box', 'Offset']);
    expect(offeredOnStart).toEqual(offeredOnDevices);
  });
});

describe('"Start a cook" disabled', () => {
  async function expectBlocked(reason: string) {
    const note = await screen.findByText(reason);
    expect(startButton().disabled).toBe(true);
    expect(startButton().title).toBe(reason);
    return note;
  }

  it('with no devices: "Claim a Device to start a Cook", linking to Devices', async () => {
    fakeApi({ devices: devicesAre() });
    renderPages('/cooks');

    const note = await expectBlocked(START_COOK_BLOCKED.noDevices);
    expect(note.closest('a')?.getAttribute('href')).toBe('/');
    expect(START_COOK_BLOCKED.noDevices).toBe('Claim a Device to start a Cook');
  });

  it('with every device cooking: "Every Device has an Active Cook"', async () => {
    fakeApi({
      activeCooks: cooking(
        makeCook({ id: 'a', deviceId: BRISKET_BOX.id }),
        makeCook({ id: 'b', deviceId: OFFSET.id })
      ),
    });
    renderPages('/cooks');

    const note = await expectBlocked(START_COOK_BLOCKED.allBusy);
    expect(note.closest('a')).toBeNull();
    expect(START_COOK_BLOCKED.allBusy).toBe('Every Device has an Active Cook');
  });

  it('when the devices cannot be read', async () => {
    fakeApi({
      devices: () => jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'boom' }),
    });
    renderPages('/cooks');
    await expectBlocked(START_COOK_BLOCKED.devicesFailed);
  });

  it.each([
    ['the devices', 'devices'],
    ['the active cooks', 'activeCooks'],
  ] as const)('while %s are loading, with no note', async (_, which) => {
    const late = deferred<Response>();
    fakeApi({ [which]: () => late.promise });
    renderPages('/cooks');

    await screen.findByText(/You have no cooks yet/);
    expect(startButton().disabled).toBe(true);
    expect(startButton().title).toBe('');
    for (const reason of Object.values(START_COOK_BLOCKED)) {
      expect(screen.queryByText(reason)).toBeNull();
    }
  });
});
