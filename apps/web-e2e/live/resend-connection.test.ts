import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ApiConnections, REQUEST_TIME_LIMIT_MS, type NetworkEvent } from './resend-connection';

/** #1045: step 13's copies of the web app's limit and warning must match the app. */
describe("the web app's request policy, as step 13 copies it", () => {
  const policy = readFileSync(resolve(__dirname, '../../web/src/api/request-policy.ts'), 'utf8');

  it("waits the app's own time limit before the resend", () => {
    expect(policy).toContain('export const REQUEST_TIME_LIMIT_MS = 20_000;');
    expect(REQUEST_TIME_LIMIT_MS).toBe(20_000);
  });

  it('reads the warning the app logs before a resend', () => {
    expect(policy).toContain(
      '`MeatGeek API: ${request.method} ${new URL(request.url).pathname} got no answer; ` +\n' +
        "      'sending it once more'"
    );
    expect(policy).toContain('console.warn(');
  });
});

/** #1045: which API connection the app's no-answer resend rode, from the page's CDP events. */
describe('ApiConnections', () => {
  const API = 'https://api.example.net/api';
  const WARNING = 'MeatGeek API: GET /api/devices got no answer; sending it once more';

  function feed(events: NetworkEvent[]): ApiConnections {
    const connections = new ApiConnections(API);
    for (const event of events) connections.record(event);
    return connections;
  }
  const request = (requestId: string, path: string, method = 'GET'): NetworkEvent => ({
    kind: 'request',
    requestId,
    method,
    url: `${API}${path}`,
  });
  const response = (requestId: string, connectionId: number, status = 200): NetworkEvent => ({
    kind: 'response',
    requestId,
    status,
    connectionId,
  });
  const warning = (text = WARNING): NetworkEvent => ({ kind: 'warning', text });

  it('finds the resend: the next request to the warned method and path, and its connection', () => {
    const connections = feed([
      request('1', '/devices'),
      response('1', 7),
      request('2', '/cooks?status=active'),
      response('2', 7),
      request('3', '/devices'), // held, never answered
      warning(),
      request('4', '/devices'),
      response('4', 12),
    ]);
    expect(connections.lastResend('GET', '/api/devices', 0)).toEqual({
      status: 200,
      connectionId: 12,
      sharedWith: [],
    });
  });

  it('names every other API response that used the resend connection', () => {
    const connections = feed([
      request('1', '/devices'),
      response('1', 7),
      request('2', '/cooks/c1/chart'),
      response('2', 9),
      request('3', '/devices'),
      warning(),
      request('4', '/devices'),
      response('4', 7),
      request('5', '/cooks?status=active'),
      response('5', 7),
    ]);
    expect(connections.lastResend('GET', '/api/devices', 0)?.sharedWith).toEqual([
      'GET /api/devices',
      'GET /api/cooks',
    ]);
  });

  it('does not count an earlier resend among the other responses', () => {
    // A resend the run met on its own shares the credentialed connection; it is not "another" response.
    const connections = feed([
      request('1', '/cooks'),
      warning('MeatGeek API: GET /api/cooks got no answer; sending it once more'),
      request('2', '/cooks'),
      response('2', 20),
      request('3', '/devices'),
      response('3', 7),
      request('4', '/devices'),
      warning(),
      request('5', '/devices'),
      response('5', 20),
    ]);
    expect(connections.lastResend('GET', '/api/devices', 0)).toEqual({
      status: 200,
      connectionId: 20,
      sharedWith: [],
    });
  });

  it('matches the warning to its method: a POST to the path is not the resend', () => {
    const connections = feed([
      request('1', '/devices'),
      warning(),
      request('2', '/devices', 'POST'),
      response('2', 5, 201),
      request('3', '/devices'),
      response('3', 8),
    ]);
    expect(connections.lastResend('GET', '/api/devices', 0)).toEqual({
      status: 200,
      connectionId: 8,
      sharedWith: [],
    });
  });

  it('says there is no resend when none was answered', () => {
    const connections = feed([request('1', '/devices'), warning(), request('2', '/devices')]);
    expect(connections.lastResend('GET', '/api/devices', 0)).toBeUndefined();
    expect(
      feed([request('1', '/devices'), response('1', 3)]).lastResend('GET', '/api/devices', 0)
    ).toBe(undefined);
  });

  it('keeps the newest resend of the path', () => {
    const connections = feed([
      request('1', '/devices'),
      warning(),
      request('2', '/devices'),
      response('2', 4),
      request('3', '/devices'),
      warning(),
      request('4', '/devices'),
      response('4', 6),
    ]);
    expect(connections.lastResend('GET', '/api/devices', 0)?.connectionId).toBe(6);
  });

  it('looks only after the responses the step saw before it began', () => {
    const connections = feed([
      request('1', '/devices'),
      warning(),
      request('2', '/devices'),
      response('2', 4),
    ]);
    const before = connections.responses;
    expect(connections.lastResend('GET', '/api/devices', before)).toBeUndefined();
    connections.record(request('3', '/devices'));
    connections.record(warning());
    connections.record(request('4', '/devices'));
    connections.record(response('4', 9));
    expect(connections.lastResend('GET', '/api/devices', before)?.connectionId).toBe(9);
  });

  it('ignores requests to other hosts and other console lines', () => {
    const connections = feed([
      { kind: 'request', requestId: 'x', method: 'GET', url: 'https://login.example/api/devices' },
      response('x', 7),
      warning('something else'),
      request('1', '/devices'),
      warning(),
      { kind: 'request', requestId: 'y', method: 'GET', url: 'https://other.example/api/devices' },
      request('2', '/devices'),
      response('2', 7),
    ]);
    expect(connections.lastResend('GET', '/api/devices', 0)).toEqual({
      status: 200,
      connectionId: 7,
      sharedWith: [],
    });
  });

  it('counts the responses it saw, so the step can tell an empty record from a shared one', () => {
    const connections = feed([request('1', '/devices'), response('1', 7), request('2', '/x')]);
    expect(connections.responses).toBe(1);
  });
});
