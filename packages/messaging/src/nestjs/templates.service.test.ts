import { afterEach, describe, expect, it } from 'vitest';
import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import type { DataSource, EntityManager } from 'typeorm';
import { MessageTemplatesService } from './templates.service';

const TENANT = '11111111-1111-4111-8111-111111111111';

interface Statement {
  readonly sql: string;
  readonly parameters: readonly unknown[];
}

/**
 * The caller's own manager, as a product inside a tenant transaction passes it,
 * remembering every statement it was sent.
 *
 * What is under test is which clock the written times come from, not
 * PostgreSQL: the upsert and the policy have their own tests against the real
 * thing.
 */
function recording(): { manager: EntityManager; statements: Statement[] } {
  const statements: Statement[] = [];

  const manager = {
    query: async (sql: string, parameters: readonly unknown[] = []) => {
      statements.push({ sql, parameters });
      return [];
    },
    getRepository: () => ({ findOneOrFail: async () => ({}) }),
  };

  return { manager: manager as unknown as EntityManager, statements };
}

describe('saving a template, against the installed time source', () => {
  afterEach(() => useTimeSource(systemTime));

  /*
   * The upsert is raw SQL, which no ORM subscriber sees: left to themselves
   * its `created_at` and `updated_at` would come from the database's clock,
   * and an editor showing "changed today" would disagree with a product whose
   * clock a test had fixed.
   */
  it('dates the row from the installed clock rather than the database', async () => {
    useTimeSource(fixedTime('2031-03-04T10:00:00.000Z'));

    const { manager, statements } = recording();
    const templates = new MessageTemplatesService({} as DataSource);

    await templates.save(
      TENANT,
      { event: 'booking.reminder24h', channel: 'sms', locale: 'ro', body: 'Pe mâine, {time}.' },
      manager,
    );

    const [upsert] = statements;

    expect(upsert?.sql).toContain('"created_at", "updated_at"');
    expect(upsert?.sql).toContain('"updated_at" = EXCLUDED."updated_at"');
    expect(upsert?.sql).not.toMatch(/\bnow\(\)|CURRENT_TIMESTAMP/i);
    expect(upsert?.parameters.at(-1)).toEqual(new Date('2031-03-04T10:00:00.000Z'));
  });
});
