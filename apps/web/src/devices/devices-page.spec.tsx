import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ApiProvider } from '../api/api-context';
import type { ApiClient } from '../api/client';
import { BRISKET_BOX, OFFSET, apiPath, deferred, installFetch, jsonResponse } from '../test/fakes';
import { createTestClient } from '../test/render';
import { DevicesPage } from './devices-page';

function page(client: ApiClient) {
  return (
    <ApiProvider client={client}>
      <MemoryRouter>
        <DevicesPage clock={() => 0} />
      </MemoryRouter>
    </ApiProvider>
  );
}

describe('DevicesPage', () => {
  it('ignores the old client’s device list when it answers after the new one', async () => {
    // The first GET /devices answers late, with Brisket Box; every later one at once, with Offset.
    const late = deferred<Response>();
    let reads = 0;
    installFetch(req => {
      if (apiPath(req) !== '/devices') {
        return jsonResponse(200, { cooks: [], limit: 100, hasMore: false });
      }
      reads += 1;
      return reads === 1 ? late.promise : jsonResponse(200, { devices: [OFFSET] });
    });
    const { rerender } = render(page(createTestClient()));

    rerender(page(createTestClient()));
    expect(await screen.findByText('Offset')).toBeTruthy();

    await act(async () => {
      late.resolve(jsonResponse(200, { devices: [BRISKET_BOX] }));
      await late.promise;
    });
    expect(screen.getByText('Offset')).toBeTruthy();
    expect(screen.queryByText('Brisket Box')).toBeNull();
  });
});
