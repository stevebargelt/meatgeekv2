import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ApiProvider } from '../api/api-context';
import type { Device } from '../api/client';
import { BRISKET_BOX, apiPath, errorResponse, installFetch, jsonResponse } from '../test/fakes';
import { createTestClient } from '../test/render';
import { CONNECTION_TEXT, connectionText } from './connection';
import { DevicesPage } from './devices-page';

/**
 * #297 — each device row says the Device's state (Live, Online or Offline) and
 * how old its latest Reading is, from GET /devices' `liveness`; never IoT
 * Hub's lagging "last heard". Every age here is measured on a fixed clock,
 * NOW; no test reads the wall clock.
 */
const NOW = Date.parse('2026-11-22T18:00:00.000Z');
/** NOW less `ms`, as the API sends latestReadingAt. */
const before = (ms: number) => new Date(NOW - ms).toISOString();

describe('connectionText', () => {
  it("Live, Online or Offline, plus the latest Reading's age", () => {
    expect(connectionText({ state: 'live', latestReadingAt: before(3_000) }, NOW)).toBe(
      'Live · last Reading 3 s ago'
    );
    expect(connectionText({ state: 'online', latestReadingAt: before(184_000) }, NOW)).toBe(
      'Online · last Reading 3 min 4 s ago'
    );
    expect(connectionText({ state: 'offline', latestReadingAt: before(26 * 3_600_000) }, NOW)).toBe(
      'Offline · last Reading 26 h 0 min ago'
    );
  });

  it('no Readings yet, when the Device has sent none since it was claimed', () => {
    expect(connectionText({ state: 'online', latestReadingAt: null }, NOW)).toBe(
      'Online · no Readings yet'
    );
    expect(connectionText({ state: 'offline', latestReadingAt: null }, NOW)).toBe(
      'Offline · no Readings yet'
    );
  });

  it('Status unknown when MeatGeek does not know the state, with the age when it has one', () => {
    expect(connectionText({ latestReadingAt: null }, NOW)).toBe('Status unknown');
    expect(connectionText({ latestReadingAt: before(600_000) }, NOW)).toBe(
      'Status unknown · last Reading 10 min 0 s ago'
    );
    expect(connectionText(undefined, NOW)).toBe('Status unknown');
  });

  it('a device clock ahead of ours reads as 0 s, never a negative age', () => {
    expect(connectionText({ state: 'live', latestReadingAt: before(-5_000) }, NOW)).toBe(
      'Live · last Reading 0 s ago'
    );
  });

  it('an unreadable timestamp reads as no Readings, never "NaN"', () => {
    expect(connectionText({ state: 'offline', latestReadingAt: 'not a time' }, NOW)).toBe(
      'Offline · no Readings yet'
    );
  });

  it('never says IoT Hub\'s "last heard", whatever the connection says', () => {
    const text = connectionText({ state: 'online', latestReadingAt: before(12_000) }, NOW);
    expect(text).not.toMatch(/heard|Connected/);
  });
});

describe("the devices page shows each Device's state", () => {
  const devices: Device[] = [
    {
      ...BRISKET_BOX,
      id: 'live',
      name: 'Live one',
      liveness: { state: 'live', latestReadingAt: before(3_000) },
    },
    {
      ...BRISKET_BOX,
      id: 'off',
      name: 'Off',
      liveness: { state: 'offline', latestReadingAt: before(184_000) },
    },
    {
      ...BRISKET_BOX,
      id: 'quiet',
      name: 'Quiet',
      liveness: { state: 'online', latestReadingAt: null },
    },
    {
      ...BRISKET_BOX,
      id: 'lost',
      name: 'Lost',
      liveness: { latestReadingAt: null },
    },
  ];

  it('renders the four texts in a Status column, aged on the injected clock', async () => {
    const { requests } = installFetch(req => {
      const path = apiPath(req);
      if (req.method === 'GET' && path === '/devices') return jsonResponse(200, { devices });
      if (req.method === 'GET' && path.startsWith('/cooks?')) {
        return jsonResponse(200, { cooks: [], limit: 100, hasMore: false });
      }
      return errorResponse(500, 'INTERNAL_SERVER_ERROR', 'unexpected', 'r');
    });
    const clock = jest.fn(() => NOW);

    render(
      <ApiProvider client={createTestClient()}>
        <MemoryRouter>
          <DevicesPage clock={clock} />
        </MemoryRouter>
      </ApiProvider>
    );

    const cellOf = async (name: string) =>
      within((await screen.findByText(name)).closest('tr') as HTMLElement).getByTestId(
        'device-connection'
      );
    const statusOf = async (name: string) => (await cellOf(name)).textContent;
    expect(await statusOf('Live one')).toBe('Live · last Reading 3 s ago');
    expect(await statusOf('Off')).toBe('Offline · last Reading 3 min 4 s ago');
    expect(await statusOf('Quiet')).toBe('Online · no Readings yet');
    expect(await statusOf('Lost')).toBe(CONNECTION_TEXT.unknown);
    // The class picks the colour: only a Live Device's row is green
    // (styles.css), and one with no state is `connection-unknown`.
    expect((await cellOf('Live one')).className).toBe('connection connection-live');
    expect((await cellOf('Off')).className).toBe('connection connection-offline');
    expect((await cellOf('Quiet')).className).toBe('connection connection-online');
    expect((await cellOf('Lost')).className).toBe('connection connection-unknown');
    expect(screen.getByRole('columnheader', { name: 'Status' })).toBeTruthy();
    // The clock is read once, when the list answered; the list is read once.
    expect(clock).toHaveBeenCalledTimes(1);
    expect(requests.filter(r => r.method === 'GET' && apiPath(r) === '/devices')).toHaveLength(1);
  });
});
