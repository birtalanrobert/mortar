import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RedisRateLimiter } from './rate-limit';

describe('a rate limit, with a time source installed', () => {
  afterEach(() => useTimeSource(systemTime));

  /**
   * The window lives under a `PEXPIRE`, which Redis counts in real time. Scores
   * taken from a fixed or moved clock would disagree with it — a window that
   * never empties under a frozen clock, or one that empties early under a
   * moved one — so the limiter sends real time whatever source is installed.
   */
  it('scores the request in real time, not the installed time', async () => {
    useTimeSource(fixedTime('2031-01-01T00:00:00Z'));
    const evaluate = vi.fn(async () => [1, 4, 0]);
    const client = { eval: evaluate } as unknown as Redis;

    const before = Date.now();
    await new RedisRateLimiter(client).consume('sms:+40700000000', { limit: 5, windowMs: 60_000 });
    const after = Date.now();

    const sent = Number((evaluate.mock.calls[0] as unknown[])[3]);
    expect(sent).toBeGreaterThanOrEqual(before);
    expect(sent).toBeLessThanOrEqual(after);
  });
});
