import type { PollClock } from '../poll';

/**
 * #952: the time the Device driver reads and waits on: the bounded poll's
 * clock, plus a cancellable deadline for a child that runs too long. Live runs
 * use {@link realDriverClock}; tests inject a fake one.
 */
export interface DriverClock extends PollClock {
  /** Call `fire` after `ms`, unless the returned function is called first. */
  after(ms: number, fire: () => void): () => void;
}

/** `Date.now` and `setTimeout`. Only live runs use it. */
export const realDriverClock: DriverClock = {
  now: () => Date.now(),
  sleep: ms => new Promise<void>(resolve => setTimeout(resolve, ms)),
  after: (ms, fire) => {
    const timer = setTimeout(fire, ms);
    return () => clearTimeout(timer);
  },
};
