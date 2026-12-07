import { afterEach, describe, expect, it } from 'vitest';
import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import type { DataSource } from 'typeorm';
import type { PaymentProvider } from '../providers/port';
import { CommerceService } from './commerce.service';
import type { Payment } from './payment.entity';

const TENANT = '11111111-1111-4111-8111-111111111111';

interface Statement {
  readonly sql: string;
  readonly parameters: readonly unknown[];
}

/**
 * A data source that hands every transaction the same manager, and remembers
 * what it was asked to write.
 *
 * Enough of TypeORM for the service to run its own transactions over: what is
 * under test is which clock the written times come from, not PostgreSQL.
 */
function recording(): { dataSource: DataSource; statements: Statement[]; saved: unknown[] } {
  const statements: Statement[] = [];
  const saved: unknown[] = [];

  const manager = {
    query: async (sql: string, parameters: readonly unknown[] = []) => {
      statements.push({ sql, parameters });
      return [];
    },
    getRepository: () => ({
      create: (row: object) => row,
      save: async (row: object) => {
        saved.push(row);
        return row;
      },
      // No payout account yet: onboarding is starting from nothing.
      findOne: async () => null,
    }),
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
    dataSource: { createQueryRunner: () => queryRunner } as unknown as DataSource,
    statements,
    saved,
  };
}

/** A provider that has already verified the business, and asks nothing else. */
const ready = {
  name: 'stripe',
  account: async () => ({ externalId: 'acct_1', status: 'ready', requirements: [] }),
  onboard: async () => ({ url: 'https://connect.example/1', expiresAt: new Date(0) }),
} as unknown as PaymentProvider;

describe('the times commerce writes, against the installed time source', () => {
  afterEach(() => useTimeSource(systemTime));

  /*
   * When money moved is the column every takings report is built from, so a
   * product that fixes its clock has to see the payment land on that clock's
   * day — and a payment recorded after the clock moved on lands on the later
   * one, not on whatever the machine says.
   */
  it('records when money was taken from the installed clock, and follows it as it moves', async () => {
    const clock = fixedTime('2031-03-04T10:00:00.000Z');
    useTimeSource(clock);

    const { dataSource, saved } = recording();
    const commerce = new CommerceService(dataSource, ready);

    await commerce.record(TENANT, {
      subject: 'booking:1',
      amount: 15000,
      currency: 'RON',
      method: 'cash',
    });

    clock.advance(1);

    await commerce.record(TENANT, {
      subject: 'booking:2',
      amount: 9000,
      currency: 'RON',
      method: 'terminal',
    });

    expect((saved as Payment[]).map((payment) => payment.takenAt?.toISOString())).toEqual([
      '2031-03-04T10:00:00.000Z',
      '2031-03-04T10:00:00.001Z',
    ]);
  });

  /*
   * The upsert is raw SQL, which no ORM subscriber sees: left to themselves its
   * `created_at` and `updated_at` would come from the database's clock while
   * `ready_at` came from the process's, and the row would disagree with itself.
   */
  it('writes the ready, created and updated times of a payout account from the installed clock', async () => {
    useTimeSource(fixedTime('2031-03-04T10:00:00.000Z'));

    const { dataSource, statements } = recording();
    const commerce = new CommerceService(dataSource, ready);

    await commerce.startOnboarding(TENANT, {
      country: 'RO',
      returnUrl: 'https://console.example/done',
      refreshUrl: 'https://console.example/again',
    });

    const upsert = statements.find((statement) =>
      statement.sql.includes('INSERT INTO "mortar_payout_accounts"'),
    );

    expect(upsert).toBeDefined();
    expect(upsert!.sql).not.toMatch(/\bnow\(\)|CURRENT_TIMESTAMP/i);
    expect(upsert!.sql).toContain('"created_at", "updated_at"');
    expect(upsert!.sql).toContain('"updated_at" = EXCLUDED."updated_at"');

    const instants = upsert!.parameters
      .filter((value): value is Date => value instanceof Date)
      .map((value) => value.toISOString());

    // `ready_at`, then the one instant bound to both `created_at` and `updated_at`.
    expect(instants).toEqual(['2031-03-04T10:00:00.000Z', '2031-03-04T10:00:00.000Z']);
  });
});
