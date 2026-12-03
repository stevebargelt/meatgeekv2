/**
 * #595: a per-User cap on /otlp requests, a fixed window per User.
 *
 * The count lives in the instance's memory, so the cap holds per Function App
 * instance: a User whose requests land on N instances gets up to N times the
 * limit. That bounds a misbehaving phone well enough for telemetry, without a
 * store write on every export.
 */
export type RateDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface RateLimiterOptions {
  /** Requests a User may make in one window. */
  limit: number;
  windowMs: number;
  /** Milliseconds since the epoch. */
  now: () => number;
  /** Above this many Users tracked, windows that have ended are forgotten. */
  maxTrackedUsers: number;
}

interface Window {
  startedAt: number;
  count: number;
}

export class FixedWindowRateLimiter {
  private readonly windows = new Map<string, Window>();

  constructor(private readonly options: RateLimiterOptions) {}

  take(userId: string): RateDecision {
    const now = this.options.now();
    const { limit, windowMs } = this.options;
    let window = this.windows.get(userId);
    if (!window || now - window.startedAt >= windowMs) {
      window = { startedAt: now, count: 0 };
      this.windows.set(userId, window);
      this.forgetEndedWindows(now);
    }
    if (window.count >= limit) {
      const retryAfterMs = window.startedAt + windowMs - now;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
    }
    window.count += 1;
    return { allowed: true };
  }

  /** Users with a window, for the memory bound's test. */
  get trackedUsers(): number {
    return this.windows.size;
  }

  private forgetEndedWindows(now: number): void {
    if (this.windows.size <= this.options.maxTrackedUsers) return;
    for (const [userId, window] of this.windows) {
      if (now - window.startedAt >= this.options.windowMs) this.windows.delete(userId);
    }
  }
}
