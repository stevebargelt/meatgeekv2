import type { Page, WebSocketRoute } from '@playwright/test';

/**
 * #878: drops the page's hub connection for real and keeps it down until
 * {@link ConnectionSwitch.restore}. Every WebSocket the page opens goes
 * through Playwright's `routeWebSocket`, passed on to the real server while
 * the switch is up. {@link ConnectionSwitch.drop} closes the open ones, both
 * sides; while it is down a new WebSocket is closed at once, and every HTTP
 * request to a hub host (the SignalR service's own negotiate, SSE or long
 * polling) and the API's `POST /negotiate` fail as a network error. The rest
 * of the API is left alone, so the page's catch-up reads go through once it
 * reconnects.
 *
 * Installed before the cook page opens its connection: a route applies only to
 * WebSockets opened after it.
 */
export class ConnectionSwitch {
  private down = false;
  private readonly open = new Set<{ page: WebSocketRoute; server: WebSocketRoute }>();
  /** Hosts the page opened a WebSocket to, but for the API's own. */
  private readonly hubHosts = new Set<string>();

  private readonly apiBaseUrl: string;

  // No parameter property: the verify skill's journey loads this file with
  // Node's own type stripping, which does not take them.
  private constructor(apiBaseUrl: string) {
    this.apiBaseUrl = apiBaseUrl;
  }

  static async install(page: Page, apiBaseUrl: string): Promise<ConnectionSwitch> {
    const sw = new ConnectionSwitch(apiBaseUrl);
    const apiHost = new URL(apiBaseUrl).host;
    await page.routeWebSocket(
      () => true,
      ws => {
        const host = new URL(ws.url()).host;
        if (host !== apiHost) sw.hubHosts.add(host);
        if (sw.down) {
          void ws.close({ code: 4000, reason: 'proof: connection down' }).catch(() => undefined);
          return;
        }
        const pair = { page: ws, server: ws.connectToServer() };
        sw.open.add(pair);
        ws.onClose(() => {
          sw.open.delete(pair);
          void pair.server.close().catch(() => undefined);
        });
        pair.server.onClose(() => {
          sw.open.delete(pair);
          void pair.page.close().catch(() => undefined);
        });
      }
    );
    await page.route(
      url => sw.down && (sw.hubHosts.has(url.host) || url.href === `${sw.apiBaseUrl}/negotiate`),
      route => route.abort('internetdisconnected')
    );
    return sw;
  }

  /**
   * Close every open WebSocket and refuse new connections. Returns how many
   * were open: 0 means the page had no WebSocket to drop.
   */
  async drop(): Promise<number> {
    this.down = true;
    const pairs = [...this.open];
    this.open.clear();
    await Promise.all(
      pairs.map(async ({ page, server }) => {
        await page.close({ code: 4000, reason: 'proof: connection down' }).catch(() => undefined);
        await server.close().catch(() => undefined);
      })
    );
    return pairs.length;
  }

  /** Let the page connect again. */
  restore(): void {
    this.down = false;
  }
}
