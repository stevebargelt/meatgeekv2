/**
 * #578 — every non-HTTP trigger main.ts registers is wrapped in
 * withTriggerMetrics under its own Function name, so a trigger added later
 * without RED metrics fails here. HTTP routes are counted by the host's
 * request telemetry and are not wrapped.
 */
import { triggerMetricsOf } from '../shared/telemetry/metrics';

const mockRegistrations: { kind: string; name: string; handler: unknown }[] = [];

jest.mock('@azure/functions', () => {
  const actual = jest.requireActual('@azure/functions');
  const capture = (kind: string) => (name: string, options: { handler: unknown }) => {
    mockRegistrations.push({ kind, name, handler: options.handler });
  };
  return {
    ...actual,
    app: {
      http: capture('http'),
      eventHub: capture('eventHub'),
      cosmosDB: capture('cosmosDB'),
      timer: capture('timer'),
      // The X-Request-ID hook; asserted in contract.spec.ts.
      hook: { postInvocation: () => undefined },
    },
  };
});

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../main');
});

describe('trigger metrics registration (main.ts)', () => {
  it('measures each non-HTTP trigger under its registered name', () => {
    const triggers = mockRegistrations.filter(r => r.kind !== 'http');
    expect(triggers.map(r => r.name)).toEqual(
      expect.arrayContaining(['broadcastTemperature', 'rollupTemperatures', 'deviceSilence'])
    );
    for (const { name, handler } of triggers) {
      expect({ name, trigger: triggerMetricsOf(handler)?.trigger }).toEqual({
        name,
        trigger: name,
      });
    }
  });

  it('leaves HTTP handlers unwrapped', () => {
    const http = mockRegistrations.filter(r => r.kind === 'http');
    expect(http.length).toBeGreaterThan(0);
    expect(http.filter(r => triggerMetricsOf(r.handler) !== undefined)).toEqual([]);
  });
});
