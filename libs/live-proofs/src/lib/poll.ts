/**
 * #949: the one bounded poll every TypeScript live proof waits through (the
 * API acceptance proofs and the web live proof). A wait says only what to
 * look at and what counts as done; the poll owns the deadline rule, the
 * pacing, the optional first-look grace and the failure message.
 *
 * The deadline rule, as #949 sets it:
 *
 * - every look that starts before the deadline runs to completion and is
 *   judged, however long it takes;
 * - no look starts at or after the deadline;
 * - between looks the poll waits the pace, cut short to the deadline.
 *
 * So a wait never gives up before its cap (the hand-written loops it replaces
 * stopped once "now plus one interval" passed the deadline, up to one interval
 * early: #925), and never runs past it by more than one look.
 *
 * It is not quite the iOS live proof's `LivePoll` (apps/ios/
 * MeatGeekLiveUITests/LiveDriver.swift). That one takes one more look after
 * the deadline, and fails only after a look that started at or after it. Here
 * no look starts at the deadline, so when the cap is a whole number of paces,
 * the last look is one pace before the cap.
 */

/** The time a poll reads and waits on. Live runs use {@link realPollClock};
 *  tests and the suites' own injected clocks pass theirs. */
export interface PollClock {
  /** Milliseconds; only differences are used. */
  now(): number;
  /** Resolve after `ms`. */
  sleep(ms: number): Promise<void>;
}

/** The real clock: `Date.now` and `setTimeout`. Only live runs use it. */
const realPollClock: PollClock = {
  now: () => Date.now(),
  sleep: ms => new Promise<void>(resolve => setTimeout(resolve, ms)),
};

interface PollOptions<T> {
  /** What is awaited: the first words of the failure message. */
  readonly awaiting: string;
  /** One look. May be asynchronous; an error it throws ends the poll. */
  readonly look: () => T | Promise<T>;
  /** Whether a look's result is the thing awaited. */
  readonly done: (result: T) => boolean;
  /** How long the poll may go on starting looks, in ms. */
  readonly capMs: number;
  /** The wait between one look ending and the next starting, in ms. */
  readonly paceMs: number;
  /**
   * Time the first look may take without counting against the cap, in ms
   * (a cold API's first answer). Only the first look's duration, up to this
   * much, moves the deadline; later looks never do. Default 0.
   */
  readonly firstLookGraceMs?: number;
  /** How the failure message shows the last result. Default `JSON.stringify`. */
  readonly render?: (last: T) => string;
  /** Default {@link realPollClock}. */
  readonly clock?: PollClock;
}

/** How a poll ended: with the first done result, or at its deadline with the
 *  last result seen and the failure message naming it. */
type PollOutcome<T> =
  | { readonly done: true; readonly value: T; readonly looks: number }
  | { readonly done: false; readonly last: T; readonly looks: number; readonly message: string };

function renderDefault(value: unknown): string {
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function seconds(ms: number): string {
  return `${ms / 1000} s`;
}

/**
 * Look until a result is done or the deadline passes, and say which. For a
 * wait whose give-up is not a failure (a "stays quiet" check), or whose
 * caller builds its own error from {@link PollOutcome.message}.
 */
export async function pollFor<T>(options: PollOptions<T>): Promise<PollOutcome<T>> {
  const clock = options.clock ?? realPollClock;
  const grace = Math.max(0, options.firstLookGraceMs ?? 0);
  const started = clock.now();
  let deadline = started + options.capMs;
  let looks = 0;
  let last: T;
  for (;;) {
    const lookStarted = clock.now();
    last = await options.look();
    looks += 1;
    if (looks === 1 && grace > 0) {
      deadline += Math.min(grace, clock.now() - lookStarted);
    }
    if (options.done(last)) {
      return { done: true, value: last, looks };
    }
    const left = deadline - clock.now();
    if (left <= 0) break;
    await clock.sleep(Math.min(options.paceMs, left));
    if (clock.now() >= deadline) break;
  }
  const render = options.render ?? renderDefault;
  return {
    done: false,
    last,
    looks,
    message: `${options.awaiting}: not done within the ${seconds(options.capMs)} cap; last saw ${render(last)}`,
  };
}

/**
 * Look until a result is done, and return it. At the deadline, throw the
 * error `fail` builds from the failure message and the last result (default
 * a plain `Error` with that message).
 */
export async function poll<T>(
  options: PollOptions<T> & { readonly fail?: (message: string, last: T) => Error }
): Promise<T> {
  const outcome = await pollFor(options);
  if (outcome.done) return outcome.value;
  throw options.fail ? options.fail(outcome.message, outcome.last) : new Error(outcome.message);
}
