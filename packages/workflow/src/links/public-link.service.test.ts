import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import type { DataSource, EntityManager } from 'typeorm';
import { afterEach, describe, expect, it } from 'vitest';
import { mintHandle, signHandle } from './handle';
import { PublicLink } from './public-link.entity';
import { PublicLinkService } from './public-link.service';

const SECRET = 'a'.repeat(32);

/**
 * One link in place of the table, so the decisions this service makes about
 * time can be shown without PostgreSQL. What the queries do against a real
 * database is in `public-link.service.integration.test.ts`.
 */
function holding(link: PublicLink) {
  const updates: Array<Record<string, unknown>> = [];
  const manager = {
    getRepository: () => ({
      findOne: async () => link,
      update: async (_where: unknown, values: Record<string, unknown>) => {
        updates.push(values);
        return { affected: 1 };
      },
    }),
  } as unknown as EntityManager;

  return { manager, updates };
}

const linkExpiring = (expiresAt: Date | null): PublicLink =>
  Object.assign(new PublicLink(), {
    id: '00000000-0000-4000-8000-000000000001',
    handle: mintHandle(),
    tenantId: '11111111-1111-4111-8111-111111111111',
    subject: 'order:117',
    party: null,
    expiresAt,
    revokedAt: null,
    revokedBy: null,
    reason: null,
  });

describe('a short public link, against the installed time source', () => {
  afterEach(() => useTimeSource(systemTime));

  const service = new PublicLinkService({} as DataSource, { secret: SECRET });

  it('stops working at exactly its expiry, and not a millisecond before', async () => {
    const clock = fixedTime('2031-05-06T07:00:00Z');
    useTimeSource(clock);

    const link = linkExpiring(new Date('2031-05-06T08:00:00Z'));
    const { manager } = holding(link);
    const token = await signHandle(link.handle, SECRET);

    clock.set('2031-05-06T07:59:59.999Z');
    expect(await service.resolve(token, manager)).toEqual({ ok: true, link });

    clock.set('2031-05-06T08:00:00Z');
    expect(await service.resolve(token, manager)).toEqual({ ok: false, reason: 'expired' });
  });

  it('records a revocation at the installed time', async () => {
    useTimeSource(fixedTime('2031-05-06T07:30:00Z'));
    const { manager, updates } = holding(linkExpiring(null));

    await service.revoke('11111111-1111-4111-8111-111111111111', 'order:117', {}, manager);

    expect(updates[0]?.revokedAt).toEqual(new Date('2031-05-06T07:30:00Z'));
  });
});
