import { afterEach, describe, expect, it } from 'vitest';
import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import type { DataSource } from 'typeorm';
import { GameEconomyService } from './game-economy.service';

interface Statement {
  readonly sql: string;
  readonly parameters: readonly unknown[];
}

/**
 * An empty ledger behind just enough of TypeORM for the service to run its own
 * transactions over, remembering every statement it was sent.
 *
 * What is under test is which clock the written times come from, not
 * PostgreSQL: the checks and the append-only trigger have their own tests
 * against the real thing.
 */
function emptyLedger(): { economy: GameEconomyService; statements: Statement[] } {
  const statements: Statement[] = [];

  const manager = {
    query: async (sql: string, parameters: readonly unknown[] = []) => {
      statements.push({ sql, parameters });

      if (sql.includes('FOR UPDATE')) return [{ balance: '0' }];

      // The entry as PostgreSQL would return it: what was written, numbered.
      if (sql.includes('INSERT INTO "mortar_economy_entries"')) {
        const [holder, currency, kind, amount, after, reason, reference, , refundOf, metadata, at] =
          parameters;
        return [
          {
            id: '33333333-3333-4333-8333-333333333333',
            seq: '1',
            holder_id: holder,
            currency,
            kind,
            amount: String(amount),
            balance_after: String(after),
            reason,
            reference,
            refund_of: refundOf,
            metadata,
            occurred_at: at,
          },
        ];
      }

      return [];
    },
  };

  const queryRunner = {
    manager,
    isTransactionActive: true,
    connect: async () => undefined,
    startTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    release: async () => undefined,
    query: async () => [],
  };

  return {
    economy: new GameEconomyService(
      { createQueryRunner: () => queryRunner } as unknown as DataSource,
      { spendOrder: ['grant', 'purchase'] },
    ),
    statements,
  };
}

describe('the times the ledger writes, against the installed time source', () => {
  afterEach(() => useTimeSource(systemTime));

  /*
   * When an entry happened is what `forget` measures a holder's records
   * against, so an entry the game gives no time for has to be dated from the
   * clock a test fixes — not from the database's, which the old
   * `COALESCE(…, now())` asked.
   */
  it('dates an entry the game gives no time for from the installed clock', async () => {
    useTimeSource(fixedTime('2031-03-04T10:00:00.000Z'));

    const { economy, statements } = emptyLedger();

    const entry = await economy.grant('account-ada', {
      currency: 'silver',
      amount: 10,
      reason: 'quest.chapter',
      idempotencyKey: 'chapter-3',
    });

    expect(entry.occurredAt).toEqual(new Date('2031-03-04T10:00:00.000Z'));

    // The balance row is made and moved on the same clock.
    const balances = statements.filter(
      (statement) =>
        statement.sql.includes('"mortar_economy_balances"') &&
        /^\s*(INSERT|UPDATE)\b/.test(statement.sql),
    );
    expect(balances).toHaveLength(2);
    for (const write of balances) {
      expect(write.parameters.at(-1)).toEqual(new Date('2031-03-04T10:00:00.000Z'));
    }

    for (const statement of statements) {
      expect(statement.sql).not.toMatch(/\bnow\(\)|CURRENT_TIMESTAMP/i);
    }
  });

  it('keeps the time the game says an entry happened, whatever the clock says', async () => {
    useTimeSource(fixedTime('2031-03-04T10:00:00.000Z'));

    const { economy } = emptyLedger();
    const happened = new Date('2031-02-01T09:30:00.000Z');

    const entry = await economy.purchase('account-ada', {
      currency: 'silver',
      amount: 260,
      reason: 'stripe.checkout',
      idempotencyKey: 'cs_test_1',
      occurredAt: happened,
    });

    expect(entry.occurredAt).toEqual(happened);
  });
});
