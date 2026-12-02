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
import { renderPages } from '../test/render';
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
 * from GET /cooks?status=active, an empty cooks list, and POST /cooks
 * answered by `startCook`. GET /cooks/{id} echoes the cook the last start
 * created, so the detail page renders after navigating.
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
  return installFetch(req => {
    const path = apiPath(req);
    const query = new URL(req.url).searchParams;
    if (req.method === 'GET' && path === '/devices') return devices();
    if (req.method === 'GET' && path.startsWith('/cooks?') && query.get('limit') === '100') {
      return activeCooks();
    }
    if (req.method === 'GET' && path.startsWith('/cooks?')) {
      return jsonResponse(200, { cooks: [], limit: 20, hasMore: false });
    }
    if (req.method === 'POST' && path === '/cooks') {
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
    await userEvent.type(within(form).getByLabelText(/^Name/), 'Ribs');
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    expect(within(form).getByText('Choose a Device.')).toBeTruthy();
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
