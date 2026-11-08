import { createRateLimiter } from './abuse';

describe('createRateLimiter', () => {
  it('blocks after the limit and allows again once the window passes', () => {
    const limiter = createRateLimiter({ limit: 2, windowMs: 1000 });
    expect(limiter.check('1.2.3.4', 0).ok).toBe(true);
    expect(limiter.check('1.2.3.4', 10).ok).toBe(true);
    expect(limiter.check('1.2.3.4', 20)).toEqual({ ok: false, code: 'rate_limited' });
    expect(limiter.check('5.6.7.8', 20).ok).toBe(true);
    expect(limiter.check('1.2.3.4', 1001).ok).toBe(true);
  });
});
