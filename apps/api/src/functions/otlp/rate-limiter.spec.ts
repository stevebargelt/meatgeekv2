import { FixedWindowRateLimiter } from './rate-limiter';

function limiter(maxTrackedUsers = 100) {
  const clock = { now: 0 };
  const rate = new FixedWindowRateLimiter({
    limit: 2,
    windowMs: 10_000,
    now: () => clock.now,
    maxTrackedUsers,
  });
  return { clock, rate };
}

describe('FixedWindowRateLimiter (#595)', () => {
  it('allows the limit in a window, then refuses until the window ends', () => {
    const { clock, rate } = limiter();
    expect(rate.take('u')).toEqual({ allowed: true });
    expect(rate.take('u')).toEqual({ allowed: true });
    clock.now = 2_500;
    expect(rate.take('u')).toEqual({ allowed: false, retryAfterSeconds: 8 });
    clock.now = 9_999;
    expect(rate.take('u')).toEqual({ allowed: false, retryAfterSeconds: 1 });
    clock.now = 10_000;
    expect(rate.take('u')).toEqual({ allowed: true });
  });

  it('does not count a refused request', () => {
    const { clock, rate } = limiter();
    rate.take('u');
    rate.take('u');
    for (let i = 0; i < 5; i += 1) rate.take('u');
    clock.now = 10_000;
    expect(rate.take('u')).toEqual({ allowed: true });
    expect(rate.take('u')).toEqual({ allowed: true });
  });

  it('forgets ended windows once it tracks more Users than its bound', () => {
    const { clock, rate } = limiter(2);
    rate.take('a');
    rate.take('b');
    clock.now = 10_000;
    rate.take('c');
    expect(rate.trackedUsers).toBe(1);
  });

  it('keeps a window still running when it forgets', () => {
    const { clock, rate } = limiter(1);
    rate.take('a');
    rate.take('a');
    clock.now = 5_000;
    rate.take('b');
    expect(rate.take('a')).toEqual({ allowed: false, retryAfterSeconds: 5 });
  });

  it('keeps ended windows while it tracks no more Users than its bound', () => {
    const { clock, rate } = limiter(2);
    rate.take('a');
    clock.now = 10_000;
    rate.take('b');
    expect(rate.trackedUsers).toBe(2);
  });
});
