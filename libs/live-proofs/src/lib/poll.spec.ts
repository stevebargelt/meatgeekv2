import { poll, pollFor, type PollClock } from './poll';

/** A fake clock: `sleep` moves the time on at once; `spend` makes a look take time. */
function fakeClock(): PollClock & { time: number; spend(ms: number): void; sleeps: number[] } {
  const sleeps: number[] = [];
  const c = {
    time: 0,
    sleeps,
    now: () => c.time,
    sleep: (ms: number) => {
      c.sleeps.push(ms);
      c.time += ms;
      return Promise.resolve();
    },
    spend: (ms: number) => {
      c.time += ms;
    },
  };
  return c;
}

/** A look that records when each look started and returns its index. */
function countingLook(c: ReturnType<typeof fakeClock>, takesMs = 0) {
  const starts: number[] = [];
  return {
    starts,
    look: () => {
      starts.push(c.time);
      c.spend(takesMs);
      return starts.length;
    },
  };
}

describe('poll (#949)', () => {
  it('returns the first result that is done', async () => {
    const clock = fakeClock();
    const { look, starts } = countingLook(clock);
    await expect(
      poll({
        awaiting: 'third look',
        look,
        done: n => n === 3,
        capMs: 60_000,
        paceMs: 5_000,
        clock,
      })
    ).resolves.toBe(3);
    expect(starts).toEqual([0, 5_000, 10_000]);
  });

  it('never gives up before the cap: it looks on until the last start before the deadline', async () => {
    // Cap 12 s, pace 5 s: the old loops stopped at 10 s, since 10 + 5 > 12.
    const clock = fakeClock();
    const { look, starts } = countingLook(clock);
    const outcome = await pollFor({
      awaiting: 'never',
      look,
      done: () => false,
      capMs: 12_000,
      paceMs: 5_000,
      clock,
    });
    expect(outcome.done).toBe(false);
    expect(starts).toEqual([0, 5_000, 10_000]);
    // The last pause is cut short to the deadline, then no look starts.
    expect(clock.sleeps).toEqual([5_000, 5_000, 2_000]);
    expect(clock.time).toBe(12_000);
  });

  it('never starts a look at the deadline', async () => {
    const clock = fakeClock();
    const { look, starts } = countingLook(clock);
    await pollFor({
      awaiting: 'never',
      look,
      done: () => false,
      capMs: 10_000,
      paceMs: 5_000,
      clock,
    });
    expect(starts).toEqual([0, 5_000]);
    expect(Math.max(...starts)).toBeLessThan(10_000);
  });

  it('judges a look that started before the deadline even when it ends after it', async () => {
    const clock = fakeClock();
    const starts: number[] = [];
    const value = await poll({
      awaiting: 'slow last answer',
      look: () => {
        starts.push(clock.time);
        clock.spend(starts.length === 2 ? 30_000 : 0); // the second look runs well past the cap
        return starts.length;
      },
      done: n => n === 2,
      capMs: 10_000,
      paceMs: 9_000,
      clock,
    });
    expect(value).toBe(2);
    expect(starts).toEqual([0, 9_000]);
    expect(clock.time).toBe(39_000);
  });

  it('stops after a look that ran past the deadline and was not done', async () => {
    const clock = fakeClock();
    const { look, starts } = countingLook(clock, 7_000);
    const outcome = await pollFor({
      awaiting: 'never',
      look,
      done: () => false,
      capMs: 10_000,
      paceMs: 1_000,
      clock,
    });
    expect(starts).toEqual([0, 8_000]);
    expect(outcome.looks).toBe(2);
    expect(clock.sleeps).toEqual([1_000]);
  });

  it('the grace delays only the first look’s deadline accounting', async () => {
    // First look is a 20 s cold start; grace 30 s: the cap counts from its end.
    const clock = fakeClock();
    const starts: number[] = [];
    const look = () => {
      starts.push(clock.time);
      clock.spend(starts.length === 1 ? 20_000 : 0);
      return starts.length;
    };
    await pollFor({
      awaiting: 'never',
      look,
      done: () => false,
      capMs: 10_000,
      paceMs: 5_000,
      firstLookGraceMs: 30_000,
      clock,
    });
    expect(starts).toEqual([0, 25_000]);
    expect(clock.time).toBe(30_000);
  });

  it('the grace covers no more of the first look than its own length', async () => {
    const clock = fakeClock();
    const starts: number[] = [];
    const look = () => {
      starts.push(clock.time);
      clock.spend(starts.length === 1 ? 20_000 : 0);
      return starts.length;
    };
    await pollFor({
      awaiting: 'never',
      look,
      done: () => false,
      capMs: 30_000,
      paceMs: 5_000,
      firstLookGraceMs: 4_000,
      clock,
    });
    // Deadline 30 + 4 = 34 s: looks at 0, 25, 30.
    expect(starts).toEqual([0, 25_000, 30_000]);
    expect(clock.time).toBe(34_000);
  });

  it('later slow looks never move the deadline, even with a grace', async () => {
    const clock = fakeClock();
    const { look, starts } = countingLook(clock, 3_000);
    await pollFor({
      awaiting: 'never',
      look,
      done: () => false,
      capMs: 10_000,
      paceMs: 1_000,
      firstLookGraceMs: 3_000,
      clock,
    });
    // Deadline 13 s (the first look's 3 s): looks at 0, 4, 8, 12.
    expect(starts).toEqual([0, 4_000, 8_000, 12_000]);
  });

  it('without a grace a slow first look counts against the cap', async () => {
    const clock = fakeClock();
    const starts: number[] = [];
    const look = () => {
      starts.push(clock.time);
      clock.spend(starts.length === 1 ? 20_000 : 0);
      return starts.length;
    };
    await pollFor({
      awaiting: 'never',
      look,
      done: () => false,
      capMs: 10_000,
      paceMs: 5_000,
      clock,
    });
    expect(starts).toEqual([0]);
  });

  it('fails naming what it waited for, the cap and the last result', async () => {
    const clock = fakeClock();
    let n = 0;
    await expect(
      poll({
        awaiting: 'alarm never recorded',
        look: () => ({ alarms: [++n] }),
        done: () => false,
        capMs: 90_000,
        paceMs: 30_000,
        clock,
      })
    ).rejects.toThrow(
      'alarm never recorded: not done within the 90 s cap; last saw {"alarms":[3]}'
    );
  });

  it('renders the last result the caller’s way, and builds the caller’s error', async () => {
    class ProofError extends Error {
      constructor(
        message: string,
        readonly last: number
      ) {
        super(message);
      }
    }
    const clock = fakeClock();
    let n = 0;
    const failure = await poll({
      awaiting: 'cook never ended',
      look: () => ++n,
      done: () => false,
      capMs: 2_000,
      paceMs: 1_000,
      render: last => `look #${last}`,
      fail: (message, last) => new ProofError(message, last),
      clock,
    }).catch((e: unknown) => e);
    if (!(failure instanceof ProofError))
      throw new Error(`expected a ProofError, got ${String(failure)}`);
    expect(failure.message).toBe('cook never ended: not done within the 2 s cap; last saw look #2');
    expect(failure.last).toBe(2);
  });

  it('awaits an asynchronous look and lets its error end the poll', async () => {
    const clock = fakeClock();
    let n = 0;
    await expect(
      poll({
        awaiting: 'x',
        look: async () => {
          n += 1;
          if (n === 2) throw new Error('look broke');
          return n;
        },
        done: () => false,
        capMs: 60_000,
        paceMs: 1_000,
        clock,
      })
    ).rejects.toThrow('look broke');
    expect(n).toBe(2);
  });

  it('pollFor reports a give-up with the last result instead of throwing', async () => {
    const clock = fakeClock();
    const { look } = countingLook(clock);
    const outcome = await pollFor({
      awaiting: 'quiet',
      look,
      done: () => false,
      capMs: 3_000,
      paceMs: 1_000,
      clock,
    });
    expect(outcome).toEqual({
      done: false,
      last: 3,
      looks: 3,
      message: 'quiet: not done within the 3 s cap; last saw 3',
    });
  });
});
