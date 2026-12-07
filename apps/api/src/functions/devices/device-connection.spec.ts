/**
 * HAR-143 — reading each device's connection from its IoT Hub twin. No Azure,
 * no clock: the concurrency cap is asserted with a fake twin client whose
 * reads stay open until the test releases them.
 */
import type { Device } from '@meatgeekv2/api-interfaces';

import {
  DeviceTwinError,
  type DeviceTwin,
  type DeviceTwinPort,
} from '../../shared/iothub/device-twin';
import {
  CONNECTION_LOOKUP_BUDGET_MS,
  CONNECTION_READ_CONCURRENCY,
  connectionFromTwin,
  type ConnectionReadOptions,
  formatConnectionCounts,
  withConnections,
} from './device-connection';

function device(id: string): Device {
  return { id, userId: 'tid:oid', name: id, model: 'MeatGeek', isActive: true };
}

function twin(connection: Pick<DeviceTwin, 'connectionState' | 'lastActivityTime'>): DeviceTwin {
  return { etag: 'e', desired: {}, reported: {}, ...connection };
}

describe('connectionFromTwin', () => {
  it('maps Connected and Disconnected', () => {
    expect(
      connectionFromTwin({ connectionState: 'Connected', lastActivityTime: '2026-11-20T12:00:00Z' })
    ).toEqual({ state: 'connected', lastActivityAt: '2026-11-20T12:00:00.000Z' });
    expect(
      connectionFromTwin({
        connectionState: 'Disconnected',
        lastActivityTime: '2026-11-20T12:00:00Z',
      })
    ).toEqual({ state: 'disconnected', lastActivityAt: '2026-11-20T12:00:00.000Z' });
  });

  it('is unknown for a missing or unexpected connectionState', () => {
    expect(connectionFromTwin({}).state).toBe('unknown');
    expect(connectionFromTwin({ connectionState: 'connected' }).state).toBe('unknown');
    expect(connectionFromTwin({ connectionState: '' }).state).toBe('unknown');
  });

  it('normalises IoT Hub’s 7-digit fractions to millisecond ISO-8601 UTC', () => {
    expect(
      connectionFromTwin({ lastActivityTime: '2026-11-20T12:34:56.9876543Z' }).lastActivityAt
    ).toBe('2026-11-20T12:34:56.987Z');
  });

  it('is null for 0001-01-01T00:00:00Z (never heard from), a missing value and garbage', () => {
    expect(
      connectionFromTwin({
        connectionState: 'Disconnected',
        lastActivityTime: '0001-01-01T00:00:00Z',
      })
    ).toEqual({ state: 'disconnected', lastActivityAt: null });
    expect(
      connectionFromTwin({ lastActivityTime: '0001-01-01T00:00:00.0000000Z' }).lastActivityAt
    ).toBeNull();
    expect(connectionFromTwin({ connectionState: 'Connected' }).lastActivityAt).toBeNull();
    expect(connectionFromTwin({ lastActivityTime: 'not a time' }).lastActivityAt).toBeNull();
  });

  describe('the device’s last reported-properties write', () => {
    const reported = (lastUpdated: unknown) => ({
      activeCookId: 'c1',
      $metadata: { $lastUpdated: lastUpdated, activeCookId: { $lastUpdated: lastUpdated } },
      $version: 3,
    });

    it('counts when lastActivityTime is unset: a device that only synced its twin', () => {
      expect(
        connectionFromTwin({
          connectionState: 'Disconnected',
          lastActivityTime: '0001-01-01T00:00:00Z',
          reported: reported('2026-11-23T09:28:49.1234567Z'),
        })
      ).toEqual({ state: 'disconnected', lastActivityAt: '2026-11-23T09:28:49.123Z' });
      expect(
        connectionFromTwin({ reported: reported('2026-11-23T09:28:49Z') }).lastActivityAt
      ).toBe('2026-11-23T09:28:49.000Z');
    });

    it('wins when it is later than lastActivityTime', () => {
      expect(
        connectionFromTwin({
          connectionState: 'Connected',
          lastActivityTime: '2026-11-23T07:51:05Z',
          reported: reported('2026-11-23T09:28:49Z'),
        }).lastActivityAt
      ).toBe('2026-11-23T09:28:49.000Z');
    });

    it('loses when lastActivityTime is later: telemetry after the last report', () => {
      expect(
        connectionFromTwin({
          lastActivityTime: '2026-11-23T09:40:00Z',
          reported: reported('2026-11-23T09:28:49Z'),
        }).lastActivityAt
      ).toBe('2026-11-23T09:40:00.000Z');
    });

    it('is ignored when it is 0001-01-01, garbage, not a string, or there is no $metadata', () => {
      for (const value of ['0001-01-01T00:00:00Z', 'not a time', 42, null, undefined]) {
        expect(connectionFromTwin({ reported: reported(value) }).lastActivityAt).toBeNull();
      }
      expect(connectionFromTwin({ reported: {} }).lastActivityAt).toBeNull();
      expect(connectionFromTwin({ reported: { $metadata: 'x' } }).lastActivityAt).toBeNull();
      expect(connectionFromTwin({ reported: { $metadata: null } }).lastActivityAt).toBeNull();
    });

    it('never reads a desired-properties time: the API writes those, not the device', () => {
      const written: DeviceTwin = {
        ...twin({}),
        desired: { $metadata: { $lastUpdated: '2026-11-23T09:30:00Z' } },
      };
      expect(connectionFromTwin(written).lastActivityAt).toBeNull();
    });
  });
});

/** Options for {@link withConnections} that collect the lines it logs. */
function logged(): { options: ConnectionReadOptions; lines: string[] } {
  const lines: string[] = [];
  return { options: { label: 'getDevices', log: line => lines.push(line) }, lines };
}

describe('withConnections', () => {
  it('keeps the input order and counts each outcome', async () => {
    const answers: Record<string, () => Promise<DeviceTwin>> = {
      a: async () =>
        twin({ connectionState: 'Connected', lastActivityTime: '2026-11-20T12:00:00Z' }),
      b: async () => twin({ connectionState: 'Disconnected' }),
      c: async () => twin({}),
      d: async () => {
        throw new DeviceTwinError('get_twin', 404);
      },
      e: async () => {
        throw new DeviceTwinError('get_twin', 500);
      },
      f: async () => {
        throw new Error('not even a DeviceTwinError');
      },
    };
    const twins: DeviceTwinPort = {
      getTwin: id => answers[id](),
      patchDesired: async () => undefined,
    };

    const { options, lines } = logged();
    const result = await withConnections(
      ['a', 'b', 'c', 'd', 'e', 'f'].map(device),
      () => twins,
      options
    );

    expect(result.devices.map(d => [d.id, d.connection])).toEqual([
      ['a', { state: 'connected', lastActivityAt: '2026-11-20T12:00:00.000Z' }],
      ['b', { state: 'disconnected', lastActivityAt: null }],
      ['c', { state: 'unknown', lastActivityAt: null }],
      ['d', { state: 'unknown', lastActivityAt: null }],
      ['e', { state: 'unknown', lastActivityAt: null }],
      ['f', { state: 'unknown', lastActivityAt: null }],
    ]);
    expect(result.counts).toEqual({
      connected: 1,
      disconnected: 1,
      unknown: 1,
      no_twin: 1,
      failed: 2,
    });
    expect(formatConnectionCounts(result.counts)).toBe(
      'connected=1 disconnected=1 unknown=1 no_twin=1 failed=2'
    );
    // #806: one line per failed read, with its code; a 404 (no twin) is not a failure.
    expect(lines).toEqual([
      'getDevices connection lookup failed device=e code=iothub_get_twin_status_500',
      'getDevices connection lookup failed device=f code=unexpected_error',
    ]);
    expect(lines.join('\n')).not.toContain('not even a DeviceTwinError');
  });

  it('makes every device unknown when the twin client cannot be built', async () => {
    const { options, lines } = logged();
    const result = await withConnections(
      [device('a'), device('b')],
      () => {
        throw new DeviceTwinError('configuration');
      },
      options
    );
    expect(result.devices.map(d => d.connection)).toEqual([
      { state: 'unknown', lastActivityAt: null },
      { state: 'unknown', lastActivityAt: null },
    ]);
    expect(result.counts.failed).toBe(2);
    expect(lines).toEqual([
      'getDevices connection lookup failed device=a code=iothub_configuration_failed',
      'getDevices connection lookup failed device=b code=iothub_configuration_failed',
    ]);
  });

  it('reads nothing for an empty list', async () => {
    const getTwin = jest.fn();
    const result = await withConnections(
      [],
      () => ({ getTwin, patchDesired: jest.fn() }),
      logged().options
    );
    expect(result.devices).toEqual([]);
    expect(getTwin).not.toHaveBeenCalled();
  });

  it(`runs at most ${CONNECTION_READ_CONCURRENCY} twin reads at once, one per device`, async () => {
    expect(CONNECTION_READ_CONCURRENCY).toBe(8);
    const total = 21;
    let inFlight = 0;
    let maxInFlight = 0;
    const started: string[] = [];
    const pending: Array<() => void> = [];
    let wake: (() => void) | undefined;
    const twins: DeviceTwinPort = {
      getTwin: id =>
        new Promise<DeviceTwin>(resolve => {
          started.push(id);
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          pending.push(() => {
            inFlight -= 1;
            resolve(twin({ connectionState: 'Connected' }));
          });
          wake?.();
        }),
      patchDesired: async () => undefined,
    };
    /** Resolves once `count` reads have started. */
    const startedAtLeast = (count: number) =>
      new Promise<void>(resolve => {
        const check = () => {
          if (started.length >= count) {
            wake = undefined;
            resolve();
          }
        };
        wake = check;
        check();
      });

    const ids = Array.from({ length: total }, (_, i) => `d${i}`);
    const result = withConnections(ids.map(device), () => twins, logged().options);

    // The first 8 start; no ninth until one of them finishes.
    await startedAtLeast(8);
    await Promise.resolve();
    expect(inFlight).toBe(8);
    expect(started).toHaveLength(8);

    // Release reads one at a time: each finished read lets exactly one more in.
    while (pending.length > 0) {
      const before = started.length;
      pending.shift()?.();
      if (before < total) {
        await startedAtLeast(before + 1);
        expect(started).toHaveLength(before + 1);
      } else {
        await Promise.resolve();
      }
      expect(inFlight).toBeLessThanOrEqual(8);
    }

    const { devices, counts } = await result;
    expect(maxInFlight).toBe(8);
    expect([...started].sort()).toEqual([...ids].sort());
    expect(devices.map(d => d.id)).toEqual(ids);
    expect(counts.connected).toBe(total);
  });

  describe('#806: the reads together get a budget', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    /** A hub where `hung` never answers and every other device is Connected. */
    function hubWithHung(hung: ReadonlySet<string>) {
      const started: string[] = [];
      const twins: DeviceTwinPort = {
        getTwin: id => {
          started.push(id);
          return hung.has(id)
            ? new Promise<DeviceTwin>(() => undefined)
            : Promise.resolve(twin({ connectionState: 'Connected' }));
        },
        patchDesired: async () => undefined,
      };
      return { twins, started };
    }

    it('answers when the budget runs out, the hung device unknown and the others unaffected', async () => {
      expect(CONNECTION_LOOKUP_BUDGET_MS).toBe(3_000);
      const { twins } = hubWithHung(new Set(['b']));
      const { options, lines } = logged();
      let settled = false;
      const result = withConnections([device('a'), device('b')], () => twins, options).then(r => {
        settled = true;
        return r;
      });

      await jest.advanceTimersByTimeAsync(CONNECTION_LOOKUP_BUDGET_MS - 1);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);

      const { devices, counts } = await result;
      expect(devices.map(d => [d.id, d.connection])).toEqual([
        ['a', { state: 'connected', lastActivityAt: null }],
        ['b', { state: 'unknown', lastActivityAt: null }],
      ]);
      expect(counts).toMatchObject({ connected: 1, failed: 1 });
      expect(lines).toEqual(['getDevices connection lookup failed device=b code=timeout']);
    });

    it('starts no read after the budget runs out, and every unread device is a timeout', async () => {
      const ids = Array.from({ length: 10 }, (_, i) => `d${i}`);
      // Two slots, both hung: nothing past the first two ever starts.
      const { twins, started } = hubWithHung(new Set(ids));
      const { options, lines } = logged();
      const result = withConnections(ids.map(device), () => twins, { ...options, limit: 2 });

      await jest.advanceTimersByTimeAsync(CONNECTION_LOOKUP_BUDGET_MS);
      const { devices, counts } = await result;

      expect(started).toEqual(['d0', 'd1']);
      expect(devices.map(d => d.connection?.state)).toEqual(ids.map(() => 'unknown'));
      expect(counts.failed).toBe(10);
      expect(lines).toHaveLength(10);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('starts no read when a slot frees after the budget, and a late answer changes nothing', async () => {
      // One slot. d0 answers only after the budget: a worker that kept going
      // would then start d1 (and later d2) on a request that already answered.
      const started: string[] = [];
      let answerD0: (twin: DeviceTwin) => void = () => undefined;
      const twins: DeviceTwinPort = {
        getTwin: id => {
          started.push(id);
          return id === 'd0'
            ? new Promise<DeviceTwin>(resolve => (answerD0 = resolve))
            : Promise.resolve(twin({ connectionState: 'Connected' }));
        },
        patchDesired: async () => undefined,
      };
      const { options, lines } = logged();
      const result = withConnections(['d0', 'd1', 'd2'].map(device), () => twins, {
        ...options,
        limit: 1,
      });

      await jest.advanceTimersByTimeAsync(CONNECTION_LOOKUP_BUDGET_MS);
      const { devices } = await result;
      answerD0(twin({ connectionState: 'Connected' }));
      await jest.advanceTimersByTimeAsync(0);

      expect(started).toEqual(['d0']);
      expect(devices.map(d => d.connection?.state)).toEqual(['unknown', 'unknown', 'unknown']);
      expect(lines).toEqual([
        'getDevices connection lookup failed device=d0 code=timeout',
        'getDevices connection lookup failed device=d1 code=timeout',
        'getDevices connection lookup failed device=d2 code=timeout',
      ]);
    });

    it('clears its timer when every read answers in time', async () => {
      const { twins } = hubWithHung(new Set());
      const result = await withConnections([device('a')], () => twins, logged().options);
      expect(result.counts.connected).toBe(1);
      expect(jest.getTimerCount()).toBe(0);
    });
  });
});
