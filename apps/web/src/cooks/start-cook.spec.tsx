import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Cook, StartCookRequest } from '../api/client';
import {
  BRISKET_BOX,
  OFFSET,
  apiPath,
  installFetch,
  jsonResponse,
  makeCook,
  type RecordedRequest,
} from '../test/fakes';
import { accessibleDescription } from '../test/a11y';
import { renderPages } from '../test/render';
import { ACTIVE_COOKS_INCOMPLETE } from '../devices/devices-page';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * The Cook POST /cooks (apps/api/src/functions/cooks/start-cook.ts) answers for
 * a valid `body`: names trimmed, each Cut's name and kind of meat trimmed, each
 * Milestone pending (as apps/web-e2e/src/fakes/api.ts does).
 */
function startedCook(body: StartCookRequest): Cook {
  const cook = makeCook({
    id: body.id,
    deviceId: body.deviceId,
    name: body.name.trim(),
    status: 'active',
  });
  if (body.smokerTarget !== undefined) cook.smokerTarget = body.smokerTarget;
  if (body.cuts !== undefined) {
    cook.cuts = body.cuts.map(cut => ({
      ...cut,
      name: cut.name.trim(),
      meatType: cut.meatType.trim(),
      milestones: cut.milestones.map(m => ({ ...m, state: 'pending' as const })),
    }));
  }
  return cook;
}

/**
 * A fake API for the devices page: two devices, the given active cooks, and
 * `startCook` answering each POST /cooks. GET /cooks/{id} returns the cook the
 * last successful start created (startedCook), so the detail page renders after navigating.
 */
function fakeApi({
  activeCooks = [],
  startCook = () => jsonResponse(201, {}),
}: {
  activeCooks?: Cook[];
  startCook?: (req: RecordedRequest) => Response;
} = {}) {
  let started: Cook | undefined;
  return installFetch(req => {
    const path = apiPath(req);
    if (req.method === 'GET' && path === '/devices') {
      return jsonResponse(200, { devices: [BRISKET_BOX, OFFSET] });
    }
    if (req.method === 'GET' && path.startsWith('/cooks?')) {
      return jsonResponse(200, { cooks: activeCooks, limit: 100, hasMore: false });
    }
    if (req.method === 'POST' && path === '/cooks') {
      const answer = startCook(req);
      if (answer.status === 200 || answer.status === 201) {
        started = startedCook(req.body as StartCookRequest);
        return jsonResponse(answer.status, started);
      }
      return answer;
    }
    if (req.method === 'GET' && started && path === `/cooks/${started.id}`) {
      return jsonResponse(200, started);
    }
    return jsonResponse(500, {
      error: 'INTERNAL_SERVER_ERROR',
      message: 'unexpected',
      requestId: 'r',
    });
  });
}

function posts(requests: RecordedRequest[]) {
  return requests.filter(r => r.method === 'POST');
}

async function openStartForm(deviceName = 'Brisket Box') {
  const row = (await screen.findByText(deviceName)).closest('tr') as HTMLElement;
  await userEvent.click(within(row).getByRole('button', { name: 'Start cook' }));
  return screen.getByRole('form', { name: `Start a cook on ${deviceName}` });
}

async function fill(form: HTMLElement, fields: Record<string, string>) {
  for (const [label, value] of Object.entries(fields)) {
    await userEvent.type(within(form).getByLabelText(new RegExp(`^${label}`)), value);
  }
}

const twinFailed = () =>
  jsonResponse(503, {
    error: 'DEVICE_TWIN_UPDATE_FAILED',
    message: 'The cook was saved but the device twin could not be updated.',
    requestId: 'req-503',
    cookId: 'whatever',
    reason: 'TWIN_UPDATE_FAILED',
  });

describe('start a cook from a device', () => {
  it('sends the form as the body, with a UUID id, and goes to /cooks/<id> on 201', async () => {
    const { requests } = fakeApi();
    renderPages('/');

    const form = await openStartForm();
    // The device is the row's: no picker (#573).
    expect(within(form).queryByLabelText('Device')).toBeNull();
    await fill(form, {
      Name: '  Saturday brisket ',
      'Smoker target': '225',
    });
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    await waitFor(() => expect(posts(requests)).toHaveLength(1));
    const body = posts(requests)[0].body as { id: string };
    expect(apiPath(posts(requests)[0])).toBe('/cooks');
    expect(body).toEqual({
      id: expect.stringMatching(UUID),
      deviceId: 'meatgeek3',
      name: 'Saturday brisket',
      smokerTarget: 225,
    });
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe(`/cooks/${body.id}`)
    );
    expect(await screen.findByRole('heading', { name: 'Saturday brisket' })).toBeTruthy();
  });

  it('leaves blank optional fields out of the body', async () => {
    const { requests } = fakeApi();
    renderPages('/');

    const form = await openStartForm();
    await fill(form, { Name: 'Ribs' });
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    await waitFor(() => expect(posts(requests)).toHaveLength(1));
    expect(Object.keys(posts(requests)[0].body as object).sort()).toEqual([
      'deviceId',
      'id',
      'name',
    ]);
  });

  it('goes to the cook on a 200 replay too', async () => {
    const { requests } = fakeApi({ startCook: () => jsonResponse(200, {}) });
    renderPages('/');

    const form = await openStartForm();
    await fill(form, { Name: 'Ribs' });
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    await waitFor(() => expect(posts(requests)).toHaveLength(1));
    const { id } = posts(requests)[0].body as { id: string };
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/cooks/${id}`));
  });

  it('on 503 DEVICE_TWIN_UPDATE_FAILED says so, and Retry resends the same id and body', async () => {
    let calls = 0;
    const { requests } = fakeApi({
      startCook: () => (++calls === 1 ? twinFailed() : jsonResponse(200, {})),
    });
    renderPages('/');

    const form = await openStartForm();
    await fill(form, { Name: 'Ribs', 'Smoker target': '250' });
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    const alert = await within(form).findByRole('alert');
    expect(alert.textContent).toContain('The cook was saved, but the device was not told');
    expect(alert.textContent).not.toContain('device twin');
    expect(alert.textContent).toContain('req-503 Open the cook');
    const openCook = within(alert).getByRole('link', { name: 'Open the cook' });
    const href = openCook.getAttribute('href');
    expect(screen.getByTestId('location').textContent).toBe('/');

    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(posts(requests)).toHaveLength(2));
    const [first, retry] = posts(requests);
    expect(retry.body).toEqual(first.body);
    const { id } = first.body as { id: string };
    expect(id).toMatch(UUID);
    expect(href).toBe(`/cooks/${id}`);
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/cooks/${id}`));
  });

  it('keeps the id when the same form is submitted again, and uses a new one after close and reopen', async () => {
    const { requests } = fakeApi({ startCook: twinFailed });
    renderPages('/');

    let form = await openStartForm();
    await fill(form, { Name: 'Ribs' });
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));
    await within(form).findByRole('alert');
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(posts(requests)).toHaveLength(2));

    await userEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('form', { name: 'Start a cook on Brisket Box' })).toBeNull();

    form = await openStartForm();
    await fill(form, { Name: 'Ribs' });
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(posts(requests)).toHaveLength(3));

    const ids = posts(requests).map(r => (r.body as { id: string }).id);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(ids[2]).toMatch(UUID);
  });

  it('on 409 COOK_ALREADY_ACTIVE links to the active cook', async () => {
    fakeApi({
      startCook: () =>
        jsonResponse(409, {
          error: 'COOK_ALREADY_ACTIVE',
          message: 'Device already has an active cook',
          requestId: 'req-409',
          activeCookId: 'cook-already-going',
        }),
    });
    renderPages('/');

    const form = await openStartForm();
    await fill(form, { Name: 'Ribs' });
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    const alert = await within(form).findByRole('alert');
    expect(alert.textContent).toContain('This device already has an active cook.');
    expect(
      within(alert).getByRole('link', { name: 'Open the active cook' }).getAttribute('href')
    ).toBe('/cooks/cook-already-going');
    expect(screen.getByTestId('location').textContent).toBe('/');
  });

  it('on 409 COOK_ALREADY_ACTIVE with no activeCookId shows the problem, with no link', async () => {
    fakeApi({
      startCook: () =>
        jsonResponse(409, {
          error: 'COOK_ALREADY_ACTIVE',
          message: 'Device already has an active cook',
          requestId: 'req-409',
        }),
    });
    renderPages('/');

    const form = await openStartForm();
    await fill(form, { Name: 'Ribs' });
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    const alert = await within(form).findByRole('alert');
    expect(alert.textContent).toContain('Device already has an active cook');
    expect(within(alert).queryByRole('link')).toBeNull();
  });

  it.each([
    [403, 'DEVICE_NOT_OWNED', 'Device not owned by the caller'],
    [400, 'VALIDATION_ERROR', 'name must be at most 100 characters'],
    [422, 'COOK_ID_REUSED', 'A cook with this id exists with a different body'],
    [500, 'INTERNAL_SERVER_ERROR', 'Cosmos is having a day'],
  ])('on %i %s shows the problem message', async (status, error, message) => {
    fakeApi({
      startCook: () => jsonResponse(status, { error, message, requestId: `req-${status}` }),
    });
    renderPages('/');

    const form = await openStartForm();
    await fill(form, { Name: 'Ribs' });
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    const alert = await within(form).findByRole('alert');
    expect(alert.textContent).toContain(message);
    expect(alert.textContent).toContain(`req-${status}`);
    expect(within(form).queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('blocks an empty name and an out-of-range smoker target before posting', async () => {
    const { requests } = fakeApi();
    renderPages('/');

    const form = await openStartForm();
    await fill(form, { Name: '   ', 'Smoker target': '1001' });
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    expect(within(form).getByText('Name is required.')).toBeTruthy();
    expect(
      within(form).getByText('Smoker target must be a number from 0 to 1000 °F.')
    ).toBeTruthy();
    expect(posts(requests)).toHaveLength(0);
  });

  it('keeps each label as its field name and its error as the description (#814)', async () => {
    fakeApi();
    renderPages('/');

    const form = await openStartForm();
    const byName = (name: string) => within(form).getByRole('textbox', { name });
    expect(byName('Name').getAttribute('aria-describedby')).toBeNull();
    await fill(form, { 'Smoker target': '1001' });
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    expect(accessibleDescription(byName('Name'))).toBe('Name is required.');
    expect(accessibleDescription(byName('Smoker target (°F) (optional)'))).toBe(
      'Smoker target must be a number from 0 to 1000 °F.'
    );
    expect(byName('Name').getAttribute('aria-invalid')).toBe('true');
  });
});

describe('device row and active cooks', () => {
  it('shows "Cooking: <name>" for a device with an active cook, and one GET /cooks?status=active for the page', async () => {
    const cook = makeCook({ id: 'cook-on-brisket-box', name: 'Saturday brisket' });
    const { requests } = fakeApi({ activeCooks: [cook] });
    renderPages('/');

    const link = await screen.findByRole('link', { name: 'Cooking: Saturday brisket' });
    expect(link.getAttribute('href')).toBe('/cooks/cook-on-brisket-box');

    const busy = screen.getByText('Brisket Box').closest('tr') as HTMLElement;
    expect(within(busy).queryByRole('button', { name: 'Start cook' })).toBeNull();
    const idle = screen.getByText('Offset').closest('tr') as HTMLElement;
    expect(within(idle).getByRole('button', { name: 'Start cook' })).toBeTruthy();
    expect(screen.queryByText(ACTIVE_COOKS_INCOMPLETE)).toBeNull();

    const cookCalls = requests.filter(r => apiPath(r).startsWith('/cooks'));
    expect(cookCalls).toHaveLength(1);
    expect(cookCalls[0].method).toBe('GET');
    expect(new URL(cookCalls[0].url).searchParams.get('status')).toBe('active');
  });

  it('still offers Start cook when the active-cook lookup fails, and says why', async () => {
    installFetch(req =>
      apiPath(req) === '/devices'
        ? jsonResponse(200, { devices: [BRISKET_BOX] })
        : jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'boom', requestId: 'req-x' })
    );
    renderPages('/');

    expect(await screen.findByRole('button', { name: 'Start cook' })).toBeTruthy();
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Could not check which devices are cooking: boom'
    );
  });

  it('treats more active cooks than one page as "may be busy": every device offers Start cook (#904)', async () => {
    const cook = makeCook({ id: 'cook-on-brisket-box', name: 'Saturday brisket' });
    installFetch(req =>
      apiPath(req) === '/devices'
        ? jsonResponse(200, { devices: [BRISKET_BOX, OFFSET] })
        : jsonResponse(200, { cooks: [cook], limit: 100, hasMore: true, continuationToken: 'n' })
    );
    renderPages('/');

    expect((await screen.findByText(ACTIVE_COOKS_INCOMPLETE)).getAttribute('role')).toBe('status');
    // A later page could hold Offset's cook too, so the first page is not the
    // list: no row claims to know, and the API's 409 says which is busy.
    expect(screen.getAllByRole('button', { name: 'Start cook' })).toHaveLength(2);
    expect(screen.queryByRole('link', { name: /^Cooking:/ })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('Cuts on the start form (#623)', () => {
  async function addCut(form: HTMLElement, fields: Record<string, string>) {
    await userEvent.click(within(form).getByRole('button', { name: 'Add cut' }));
    const cuts = within(form).getAllByRole('group', { name: /^Cut \d+$/ });
    const cut = cuts[cuts.length - 1];
    await fill(cut, fields);
    return cut;
  }

  async function addMilestone(cut: HTMLElement, fields: Record<string, string>) {
    await userEvent.click(within(cut).getByRole('button', { name: 'Add milestone' }));
    const milestones = within(cut).getAllByRole('group', { name: /^Milestone \d+$/ });
    const milestone = milestones[milestones.length - 1];
    await fill(milestone, fields);
    return milestone;
  }

  it('sends the Cut and its Milestone, and the new Cook page shows them', async () => {
    const { requests } = fakeApi();
    renderPages('/');

    const form = await openStartForm();
    await fill(form, { Name: 'Saturday brisket' });
    const cut = await addCut(form, { Name: 'Brisket', 'Kind of meat': 'beef', Weight: '14' });
    await userEvent.selectOptions(within(cut).getByLabelText('Food Port'), '2');
    await addMilestone(cut, {
      'Temperature \\(°F\\)': '165',
      Action: 'Wrap',
      'Smoker target \\(°F\\)': '275',
    });
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    await waitFor(() => expect(posts(requests)).toHaveLength(1));
    const body = posts(requests)[0].body as {
      cuts: { id: string; milestones: { id: string }[] }[];
    };
    expect(body.cuts).toEqual([
      {
        id: expect.stringMatching(UUID),
        name: 'Brisket',
        meatType: 'beef',
        weight: 14,
        foodPort: 2,
        milestones: [
          { id: expect.stringMatching(UUID), temperature: 165, action: 'Wrap', smokerTarget: 275 },
        ],
      },
    ]);
    const shown = await screen.findByRole('listitem', { name: 'Food 2: Brisket' });
    expect(shown.textContent).toContain('beef · 14 lb');
    expect(shown.textContent).toContain('165 °F · Wrap · smoker to 275 °F');
  });

  it('removes a Milestone and a Cut, and a Cook with none of them sends no cuts', async () => {
    const { requests } = fakeApi();
    renderPages('/');

    const form = await openStartForm();
    await fill(form, { Name: 'Ribs' });
    const cut = await addCut(form, { Name: 'Ribs', 'Kind of meat': 'pork' });
    await addMilestone(cut, { Action: 'Spritz' });
    await userEvent.click(within(cut).getByRole('button', { name: 'Remove milestone 1' }));
    expect(within(cut).queryByRole('group', { name: 'Milestone 1' })).toBeNull();
    await userEvent.click(within(cut).getByRole('button', { name: 'Remove cut 1' }));
    expect(within(form).queryByRole('group', { name: 'Cut 1' })).toBeNull();

    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(posts(requests)).toHaveLength(1));
    expect(posts(requests)[0].body).not.toHaveProperty('cuts');
  });

  it('offers each Food Port to one Cut only', async () => {
    fakeApi();
    renderPages('/');

    const form = await openStartForm();
    const first = await addCut(form, {});
    const second = await addCut(form, {});
    const port = (cut: HTMLElement) => within(cut).getByLabelText('Food Port') as HTMLSelectElement;
    expect(port(first).value).toBe('1');
    expect(port(second).value).toBe('2');
    const option = (cut: HTMLElement, value: string) =>
      within(cut).getByRole('option', { name: `Food ${value}` }) as HTMLOptionElement;
    expect(option(second, '1').disabled).toBe(true);
    expect(option(first, '2').disabled).toBe(true);
    expect(option(first, '3').disabled).toBe(false);
    expect(option(first, '1').disabled).toBe(false);
    expect(option(second, '2').disabled).toBe(false);
  });

  it('edits and removes only the Cut or Milestone it belongs to', async () => {
    fakeApi();
    renderPages('/');

    const form = await openStartForm();
    expect(within(form).getByText('No cuts.')).toBeTruthy();
    const first = await addCut(form, { Name: 'Brisket' });
    expect(within(form).queryByText('No cuts.')).toBeNull();
    const second = await addCut(form, { Name: 'Ribs' });
    const value = (scope: HTMLElement, label: string) =>
      (within(scope).getByLabelText(new RegExp(`^${label}`)) as HTMLInputElement).value;
    expect(value(first, 'Name')).toBe('Brisket');
    expect(value(second, 'Name')).toBe('Ribs');

    await addMilestone(second, { Action: 'Wrap' });
    await addMilestone(second, { Action: 'Pull' });
    await userEvent.click(within(second).getByRole('button', { name: 'Remove milestone 1' }));
    const left = within(second).getAllByRole('group', { name: /^Milestone \d+$/ });
    expect(left).toHaveLength(1);
    expect(value(left[0], 'Action')).toBe('Pull');

    await userEvent.click(within(form).getByRole('button', { name: 'Remove cut 1' }));
    const cuts = within(form).getAllByRole('group', { name: /^Cut \d+$/ });
    expect(cuts).toHaveLength(1);
    expect(value(cuts[0], 'Name')).toBe('Ribs');
  });

  it('offers a number keypad for numbers only', async () => {
    fakeApi();
    renderPages('/');

    const form = await openStartForm();
    const cut = await addCut(form, {});
    const milestone = await addMilestone(cut, {});
    const mode = (scope: HTMLElement, label: string) =>
      within(scope)
        .getByLabelText(new RegExp(`^${label}`))
        .getAttribute('inputmode');
    expect(mode(cut, 'Name')).toBeNull();
    expect(mode(cut, 'Kind of meat')).toBeNull();
    expect(mode(cut, 'Weight')).toBe('decimal');
    expect(mode(milestone, 'Temperature')).toBe('decimal');
    expect(mode(milestone, 'Action')).toBeNull();
    expect(mode(milestone, 'Smoker target')).toBe('decimal');
  });

  async function startWithOneCut(form: HTMLElement) {
    await fill(form, { Name: 'Ribs' });
    const cut = await addCut(form, { Name: 'Brisket', 'Kind of meat': 'beef' });
    await addMilestone(cut, { 'Temperature \\(°F\\)': '165', Action: 'Wrap' });
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));
    return cut;
  }

  it('shows a 400 about a Cut that names no field on the Cut', async () => {
    const message = 'cuts: Each Cut needs a unique id';
    fakeApi({
      startCook: () =>
        jsonResponse(400, { error: 'VALIDATION_ERROR', message, requestId: 'req-400' }),
    });
    renderPages('/');

    const form = await openStartForm();
    const cut = await startWithOneCut(form);
    // Its own element, not text loose in the Cut's fieldset.
    expect((await within(cut).findByText(message)).parentElement).toBe(cut);
    expect(within(form).queryByRole('alert')).toBeNull();
  });

  it('shows a 400 about cuts with a code other than VALIDATION_ERROR as a problem, not next to a field', async () => {
    const message = 'cuts: Each Cut needs a name';
    fakeApi({
      startCook: () => jsonResponse(400, { error: 'BAD_REQUEST', message, requestId: 'r' }),
    });
    renderPages('/');

    const form = await openStartForm();
    const cut = await startWithOneCut(form);
    expect((await within(form).findByRole('alert')).textContent).toContain(message);
    expect(within(cut).getByLabelText(/^Name/).getAttribute('aria-invalid')).toBeNull();
  });

  it('replaces an earlier problem with a 400 next to its Cut field', async () => {
    const message = 'cuts: Each Cut needs a name';
    let calls = 0;
    fakeApi({
      startCook: () =>
        ++calls === 1
          ? jsonResponse(500, { error: 'INTERNAL_SERVER_ERROR', message: 'boom', requestId: 'r' })
          : jsonResponse(400, { error: 'VALIDATION_ERROR', message, requestId: 'r' }),
    });
    renderPages('/');

    const form = await openStartForm();
    const cut = await startWithOneCut(form);
    expect(await within(form).findByRole('alert')).toBeTruthy();
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    expect(await within(cut).findByText(message)).toBeTruthy();
    expect(within(form).queryByRole('alert')).toBeNull();
  });

  it('disables Add cut once every Food Port has a Cut, and enables it again on a removal', async () => {
    fakeApi();
    renderPages('/');

    const form = await openStartForm();
    const addButton = () =>
      within(form).getByRole('button', { name: 'Add cut' }) as HTMLButtonElement;
    for (let i = 0; i < 3; i++) await addCut(form, {});
    expect(addButton().disabled).toBe(false);
    await addCut(form, {});
    expect(addButton().disabled).toBe(true);

    await userEvent.click(within(form).getByRole('button', { name: 'Remove cut 4' }));
    expect(addButton().disabled).toBe(false);
  });

  it('edits and removes one Cut of several, and sends the rest on their Food Ports', async () => {
    const { requests } = fakeApi();
    renderPages('/');

    const form = await openStartForm();
    expect(within(form).getByText('No cuts.')).toBeTruthy();
    await fill(form, { Name: 'Ribs' });
    const first = await addCut(form, { Name: 'Spare', 'Kind of meat': 'pork' });
    expect(within(form).queryByText('No cuts.')).toBeNull();
    const second = await addCut(form, { Name: 'Baby back', 'Kind of meat': 'pork' });
    await addCut(form, { Name: 'Beef', 'Kind of meat': 'beef' });
    await addCut(form, { Name: 'Short', 'Kind of meat': 'beef' });
    await userEvent.click(within(second).getByRole('button', { name: 'Remove cut 2' }));
    expect(
      within(form)
        .getAllByRole('group', { name: /^Cut \d+$/ })
        .map(group => (within(group).getByLabelText(/^Name/) as HTMLInputElement).value)
    ).toEqual(['Spare', 'Beef', 'Short']);
    expect((within(first).getByLabelText('Food Port') as HTMLSelectElement).value).toBe('1');

    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(posts(requests)).toHaveLength(1));
    const body = posts(requests)[0].body as { cuts: { name: string; foodPort: number }[] };
    expect(body.cuts.map(c => [c.name, c.foodPort])).toEqual([
      ['Spare', 1],
      ['Beef', 3],
      ['Short', 4],
    ]);
  });

  it('blocks a Cut and Milestone with missing fields before posting, next to each field', async () => {
    const { requests } = fakeApi();
    renderPages('/');

    const form = await openStartForm();
    await fill(form, { Name: 'Ribs' });
    const cut = await addCut(form, {});
    const milestone = await addMilestone(cut, {});
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    expect(within(cut).getByText('Name is required.')).toBeTruthy();
    expect(within(cut).getByText('Kind of meat is required.')).toBeTruthy();
    expect(within(milestone).getByText('Temperature is required.')).toBeTruthy();
    expect(within(milestone).getByText('Action is required.')).toBeTruthy();
    expect(posts(requests)).toHaveLength(0);

    // Each label stays the field's name; its error is the description (#814).
    const named = (group: HTMLElement, name: string) =>
      within(group).getByRole('textbox', { name });
    const described: [HTMLElement, string, string][] = [
      [cut, 'Name', 'Name is required.'],
      [cut, 'Kind of meat', 'Kind of meat is required.'],
      [milestone, 'Temperature (°F)', 'Temperature is required.'],
      [milestone, 'Action', 'Action is required.'],
    ];
    for (const [group, name, message] of described) {
      expect(accessibleDescription(named(group, name))).toBe(message);
    }
    expect(named(cut, 'Weight (lb) (optional)').getAttribute('aria-describedby')).toBeNull();
    expect(
      named(milestone, 'Smoker target (°F) (optional)').getAttribute('aria-describedby')
    ).toBeNull();
  });

  it.each([
    [400, 'cuts: a Cut name must be at most 100 characters', 'Cut 1', 'Name'],
    [400, 'cuts: Each Milestone needs an action', 'Milestone 1', 'Action'],
    [400, 'cuts: Food Port 1 has more than one Cut', 'Cut 1', 'Food Port'],
    // The error code decides, not the status (#904): a 422 VALIDATION_ERROR goes to its field too.
    [422, 'cuts: Each Milestone needs an action', 'Milestone 1', 'Action'],
  ])(
    'shows the %i VALIDATION_ERROR "%s" next to its field',
    async (status, message, group, label) => {
      fakeApi({
        startCook: () =>
          jsonResponse(status, { error: 'VALIDATION_ERROR', message, requestId: 'req-400' }),
      });
      renderPages('/');

      const form = await openStartForm();
      await fill(form, { Name: 'Ribs' });
      const cut = await addCut(form, { Name: 'Brisket', 'Kind of meat': 'beef' });
      await addMilestone(cut, { 'Temperature \\(°F\\)': '165', Action: 'Wrap' });
      await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

      const field = within(within(form).getByRole('group', { name: group })).getByLabelText(
        new RegExp(`^${label}`)
      );
      await waitFor(() => expect(field.getAttribute('aria-invalid')).toBe('true'));
      // The message describes the field and stays out of its name (#814).
      expect(accessibleDescription(field)).toBe(message);
      expect(
        within(within(form).getByRole('group', { name: group })).getByRole(
          field.tagName === 'SELECT' ? 'combobox' : 'textbox',
          { name: label }
        )
      ).toBe(field);
      expect(within(form).queryByRole('alert')).toBeNull();
    }
  );

  it("takes and shows a celsius device's temperatures in °C, and sends °F", async () => {
    const celsius = { ...BRISKET_BOX, configuration: { temperatureUnit: 'celsius' as const } };
    let started: Cook | undefined;
    const { requests } = installFetch(req => {
      const path = apiPath(req);
      if (req.method === 'GET' && path === '/devices') {
        return jsonResponse(200, { devices: [celsius] });
      }
      if (req.method === 'GET' && path.startsWith('/cooks?')) {
        return jsonResponse(200, { cooks: [], limit: 100, hasMore: false });
      }
      if (req.method === 'POST' && path === '/cooks') {
        started = startedCook(req.body as StartCookRequest);
        return jsonResponse(201, started);
      }
      if (req.method === 'GET' && started && path === `/cooks/${started.id}`) {
        return jsonResponse(200, started);
      }
      return jsonResponse(404, { error: 'NOT_FOUND', message: 'no', requestId: 'r' });
    });
    renderPages('/');

    const form = await openStartForm();
    await fill(form, { Name: 'Brisket', 'Smoker target \\(°C\\)': '121' });
    const cut = await addCut(form, { Name: 'Brisket', 'Kind of meat': 'beef' });
    await addMilestone(cut, {
      'Temperature \\(°C\\)': '95',
      Action: 'Pull',
      'Smoker target \\(°C\\)': '107.2',
    });
    await userEvent.click(within(form).getByRole('button', { name: 'Start' }));

    await waitFor(() => expect(posts(requests)).toHaveLength(1));
    const body = posts(requests)[0].body as Cook;
    expect(body.smokerTarget).toBe(249.8);
    expect(body.cuts?.[0].milestones).toEqual([
      { id: expect.stringMatching(UUID), temperature: 203, action: 'Pull', smokerTarget: 225 },
    ]);
    // The Cook page shows its Cuts once it has read the Device's unit (#649).
    const shown = await screen.findByRole('listitem', { name: 'Food 1: Brisket' });
    expect(shown.textContent).toContain('95 °C · Pull · smoker to 107.2 °C');
  });
});
