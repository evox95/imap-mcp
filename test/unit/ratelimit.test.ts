import { describe, expect, it } from 'vitest';
import { SlidingWindowLimit } from '../../src/ratelimit.js';

describe('SlidingWindowLimit', () => {
  it('allows the configured number of reservations and rejects the next', () => {
    const limit = new SlidingWindowLimit(2, 1000, () => 50);
    const releaseFirst = limit.take();
    const releaseSecond = limit.take();
    expect(() => limit.take()).toThrow(expect.objectContaining({ code: 'RATE_LIMITED' }));
    releaseFirst();
    expect(() => limit.take()).not.toThrow();
    releaseSecond();
  });

  it('expires hits as the time window slides forward', () => {
    let now = 0;
    const limit = new SlidingWindowLimit(2, 100, () => now);
    limit.take();
    limit.take();
    now = 99;
    expect(() => limit.take()).toThrow(expect.objectContaining({ code: 'RATE_LIMITED' }));
    now = 100;
    expect(() => limit.take()).not.toThrow();
  });

  it('release returns one reservation to the limit', () => {
    const limit = new SlidingWindowLimit(1, 1000, () => 10);
    const release = limit.take();
    expect(() => limit.take()).toThrow();
    release();
    expect(() => limit.take()).not.toThrow();
    release();
  });
});
