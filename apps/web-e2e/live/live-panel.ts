import { pollFor, type PollClock } from '@meatgeekv2/live-proofs';
import { livePanelConnection, livePanelGaveUp } from './helpers';

/**
 * What the check reads of the panel: a Playwright `Locator` live, a fake in
 * live-panel.test.ts.
 */
export interface LivePanel {
  getAttribute(name: string, options?: { timeout?: number }): Promise<string | null>;
  getByTestId(testId: string): {
    textContent(options?: { timeout?: number }): Promise<string | null>;
  };
}

/** How often the check reads the panel again. */
const POLL_MS = 250;

/**
 * Step 5's check: the cook page's live panel is connected to the hub. A
 * standing device keeps the last run's reading, so a connected panel can open
 * Online or Offline with an old Reading; that passes. "Connecting…" and "Reconnecting…"
 * are read again until the panel connects; "Sign in again" fails at once,
 * since the app tries nothing more after it. Shared with the mocked browser
 * test (src/live-panel-connected.spec.ts), which seeds an old reading.
 *
 * `timeoutMs` bounds the wait (the live proof passes 30 s). Without it the
 * check has no deadline of its own: it ends when the panel connects or gives
 * up, or at the test's timeout (HAR-121: the mocked test's verdict never
 * depends on how fast the machine is). The wait goes through the live proofs'
 * bounded poll (#949) on `clock`, the real one unless a test passes another.
 */
export async function expectLivePanelConnected(
  panel: LivePanel,
  timeoutMs?: number,
  clock?: PollClock
): Promise<void> {
  const outcome = await pollFor({
    awaiting: 'the live panel is not connected',
    look: () => readLivePanel(panel),
    done: read => read.verdict === 'connected' || read.gaveUp,
    capMs: timeoutMs ?? Infinity,
    paceMs: POLL_MS,
    render: read => read.verdict,
    clock,
  });
  if (!outcome.done) throw new Error(outcome.message);
  if (outcome.value.gaveUp) {
    throw new Error(
      `the live panel is not connected, and has stopped trying: ${outcome.value.verdict}`
    );
  }
}

/** One read of the panel: the check's verdict on it, and whether the app has given up. */
async function readLivePanel(panel: LivePanel): Promise<{ verdict: string; gaveUp: boolean }> {
  // Short per-read bounds only keep the poll looking while the panel is not
  // on the page yet; a read that misses is read again.
  const state = await panel.getAttribute('data-state', { timeout: 1_000 }).catch(() => null);
  const badge = await panel
    .getByTestId('live-badge')
    .textContent({ timeout: 1_000 })
    .catch(() => null);
  return { verdict: livePanelConnection(state, badge), gaveUp: livePanelGaveUp(state, badge) };
}
