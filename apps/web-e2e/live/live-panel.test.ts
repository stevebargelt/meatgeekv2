import type { PollClock } from '@meatgeekv2/live-proofs';
import { expectLivePanelConnected, type LivePanel } from './live-panel';

/** #949: step 5's and step 9's wait, on a fake clock: no real time passes. */
describe('expectLivePanelConnected', () => {
  function fakeClock(): PollClock & { readonly sleeps: number[] } {
    let t = 0;
    const sleeps: number[] = [];
    return {
      sleeps,
      now: () => t,
      sleep: async ms => {
        sleeps.push(ms);
        t += ms;
      },
    };
  }

  /** A panel that shows each `[data-state, badge]` in turn, then the last one for good. */
  function panel(shows: ReadonlyArray<readonly [string, string]>): LivePanel & { reads: number } {
    let index = 0;
    const current = () => shows[Math.min(index, shows.length - 1)];
    const fake = {
      reads: 0,
      getAttribute: async () => {
        fake.reads += 1;
        return current()[0];
      },
      getByTestId: () => ({
        textContent: async () => {
          const badge = current()[1];
          index += 1;
          return badge;
        },
      }),
    };
    return fake;
  }

  const connecting = ['connecting', 'Connecting…'] as const;
  const live = ['live', 'Live · last Reading 3 s ago'] as const;

  it('reads every 250 ms until the panel connects', async () => {
    const clock = fakeClock();
    const p = panel([connecting, connecting, live]);
    await expectLivePanelConnected(p, 30_000, clock);
    expect(p.reads).toBe(3);
    expect(clock.sleeps).toEqual([250, 250]);
  });

  it('fails at once on "Sign in again", without waiting', async () => {
    const clock = fakeClock();
    await expect(
      expectLivePanelConnected(panel([['signed-out', 'Sign in again']]), 30_000, clock)
    ).rejects.toThrow('the live panel is not connected, and has stopped trying: ');
    expect(clock.sleeps).toEqual([]);
  });

  it('reads up to its cap, never at it, then names the cap and what the panel said', async () => {
    const clock = fakeClock();
    const p = panel([connecting]);
    await expect(expectLivePanelConnected(p, 30_000, clock)).rejects.toThrow(
      'the live panel is not connected: not done within the 30 s cap; last saw not connected'
    );
    // A read at 0, 250 ms, …, 29.75 s: 120 reads, none at 30 s.
    expect(p.reads).toBe(120);
    expect(clock.now()).toBe(30_000);
  });
});
