import { afterEach, describe, expect, it } from 'vitest';
import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import { MemoryStorage } from './memory.storage';

describe('a presigned upload', () => {
  afterEach(() => useTimeSource(systemTime));

  it('expires by the installed clock, so a test that fixes the time sees it lapse', async () => {
    /*
     * The expiry a product hands its client is a time the product decides with,
     * so it has to be counted from the same "now" as everything else — not
     * from the machine's clock, which a test or a local environment may have
     * moved away from.
     */
    useTimeSource(fixedTime('2031-05-20T12:00:00Z'));

    const upload = await new MemoryStorage().presignUpload('tenants/t/request/a/file', {
      expiresInSeconds: 600,
    });

    expect(upload.expiresAt.toISOString()).toBe('2031-05-20T12:10:00.000Z');
  });
});
