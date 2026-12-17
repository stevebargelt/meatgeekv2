import type { Page } from '@playwright/test';

/**
 * #1045: which connection the web app's no-answer resend (#919, #1043) rode.
 *
 * The app sends a request that got no answer once more with `credentials:
 * 'include'` (apps/web/src/api/request-policy.ts), so Chromium sends it on a
 * connection outside the pool every other API request uses, and not on the
 * one that went silent. That works only while the API's CORS answers
 * `Access-Control-Allow-Credentials: true`; without it the resend fails as a
 * CORS error. This record proves both from the page's own network events: the
 * resend answered, and on a connection no other API response used.
 *
 * Everything comes from one CDP session (the console line from `Runtime`, the
 * requests and responses from `Network`), so the warning arrives before the
 * resend's request: the renderer logs it before it calls fetch.
 */

/** One CDP event, cut down to what the record reads. */
export type NetworkEvent =
  | { readonly kind: 'warning'; readonly text: string }
  | {
      readonly kind: 'request';
      readonly requestId: string;
      readonly method: string;
      readonly url: string;
    }
  | {
      readonly kind: 'response';
      readonly requestId: string;
      readonly status: number;
      readonly connectionId: number;
    };

export interface Resend {
  readonly status: number;
  readonly connectionId: number;
  /** `<method> <path>` of each other API response on the resend's connection. */
  readonly sharedWith: readonly string[];
}

/**
 * #1043: the web app's time limit on one attempt (REQUEST_TIME_LIMIT_MS in
 * apps/web/src/api/request-policy.ts), after which it sends a GET once more.
 * resend-connection.test.ts fails when they part.
 */
export const REQUEST_TIME_LIMIT_MS = 20_000;

/**
 * The console line the app logs before a resend (request-policy.ts's
 * warnRetry). resend-connection.test.ts fails when they part.
 */
const WARNING = /^MeatGeek API: (\S+) (\S+) got no answer; sending it once more$/;

interface SentRequest {
  readonly method: string;
  readonly path: string;
  readonly resend: boolean;
}

export class ApiConnections {
  /** API responses recorded. */
  responses = 0;

  private readonly apiPrefix: string;
  /** `<method> <path>` warned about and not yet sent again. */
  private readonly pending = new Set<string>();
  private readonly requests = new Map<string, SentRequest>();
  private readonly answered: Array<SentRequest & { status: number; connectionId: number }> = [];

  // No parameter property: the verify skill's journey loads this file with
  // Node's own type stripping, which does not take them.
  constructor(apiBaseUrl: string) {
    this.apiPrefix = `${apiBaseUrl.replace(/\/+$/, '')}/`;
  }

  record(event: NetworkEvent): void {
    if (event.kind === 'warning') {
      const match = WARNING.exec(event.text);
      if (match) this.pending.add(`${match[1]} ${match[2]}`);
      return;
    }
    if (event.kind === 'request') {
      if (!event.url.startsWith(this.apiPrefix)) return;
      const path = new URL(event.url).pathname;
      const key = `${event.method} ${path}`;
      const resend = this.pending.delete(key);
      this.requests.set(event.requestId, { method: event.method, path, resend });
      return;
    }
    const sent = this.requests.get(event.requestId);
    if (!sent) return;
    this.responses += 1;
    this.answered.push({ ...sent, status: event.status, connectionId: event.connectionId });
  }

  /**
   * The newest answered resend of `<method> <path>` among the responses after
   * the first `after` ({@link responses} read earlier), or undefined when none
   * was answered.
   */
  lastResend(method: string, path: string, after: number): Resend | undefined {
    const resend = this.answered
      .slice(after)
      .reverse()
      .find(r => r.resend && r.method === method && r.path === path);
    if (!resend) return undefined;
    const sharedWith = this.answered
      .filter(r => !r.resend && r.connectionId === resend.connectionId)
      .map(r => `${r.method} ${r.path}`);
    return { status: resend.status, connectionId: resend.connectionId, sharedWith };
  }
}

/**
 * Feed `connections` from a CDP session on `page`. Installed before the page
 * sends its first API request, so every other response is on record.
 */
export async function watchApiConnections(page: Page, connections: ApiConnections): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  cdp.on('Runtime.consoleAPICalled', event => {
    const text = event.args[0]?.value;
    if (event.type === 'warning' && typeof text === 'string') {
      connections.record({ kind: 'warning', text });
    }
  });
  cdp.on('Network.requestWillBeSent', event => {
    connections.record({
      kind: 'request',
      requestId: event.requestId,
      method: event.request.method,
      url: event.request.url,
    });
  });
  cdp.on('Network.responseReceived', event => {
    connections.record({
      kind: 'response',
      requestId: event.requestId,
      status: event.response.status,
      connectionId: event.response.connectionId,
    });
  });
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
}
