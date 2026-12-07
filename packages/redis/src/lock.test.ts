import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RedisLocks } from './lock';

/** A lock that somebody else always holds. Acquiring against a real Redis is in `redis.integration.test.ts`. */
const alwaysHeld = () =>
  ({ set: vi.fn(async () => null) }) as unknown as Redis & {
    set: ReturnType<typeof vi.fn>;
  };

describe('waiting for a lock, with a time source installed', () => {
  afterEach(() => useTimeSource(systemTime));

  /**
   * The wait is measured on the monotonic clock, not the installed source. A
   * fixed test clock never moves, so a deadline read from it would never pass
   * and a contended lock would be waited for for ever.
   */
  it('gives up after the wait it was given, though the installed clock stands still', async () => {
    useTimeSource(fixedTime('2031-01-01T00:00:00Z'));
    const client = alwaysHeld();

    const startedAt = performance.now();
    const lock = await new RedisLocks(client).acquire('contended', {
      waitMs: 60,
      retryDelayMs: 10,
    });

    expect(lock).toBeNull();
    expect(client.set.mock.calls.length).toBeGreaterThan(1);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(55);
  });
});
