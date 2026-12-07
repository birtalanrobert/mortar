import { afterEach, describe, expect, it } from 'vitest';
import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import type { DataSource } from 'typeorm';
import { NoBilling } from '../providers/none';
import { BillingService } from './billing.service';
import { BillingPlan } from './plan.entity';

const TENANT = '11111111-1111-4111-8111-111111111111';
const DAY = 86_400_000;

/** When the unpaid invoice under test went unpaid. */
const UNPAID = Date.parse('2031-03-01T08:00:00.000Z');

interface Statement {
  readonly sql: string;
  readonly parameters: readonly unknown[];
}

/**
 * One tenant's subscription and one plan, held in memory, behind just enough
 * of TypeORM for the service to run its own transactions over.
 *
 * What is under test is which clock the service asks, not PostgreSQL: the
 * policy and the upsert have their own tests against the real thing.
 */
function oneSubscription(subscription: Record<string, unknown>) {
  const statements: Statement[] = [];

  const plan = {
    code: 'salon',
    name: 'Salon',
    interval: 'month',
    currency: 'RON',
    basePrice: '10000',
    includedQuantity: 0,
    tiers: [],
    limits: {},
    features: [],
    trialDays: 0,
    externalPriceId: null,
    sellable: true,
    sortOrder: 0,
  };

  const manager = {
    query: async (sql: string, parameters: readonly unknown[] = []) => {
      statements.push({ sql, parameters });
      return sql.trimStart().startsWith('SELECT')
        ? [
            {
              id: 'usage-1',
              tenant_id: TENANT,
              meter: 'sms_segment',
              day: '2031-03-03',
              quantity: 4,
            },
          ]
        : [];
    },
    getRepository: () => ({
      findOne: async () => subscription,
      update: async (_where: object, patch: object) => {
        Object.assign(subscription, patch);
      },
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

  const dataSource = {
    createQueryRunner: () => queryRunner,
    getRepository: (target: unknown) => {
      if (target !== BillingPlan) throw new Error('Only plans are read outside a tenant.');
      return { findOne: async () => plan };
    },
  } as unknown as DataSource;

  return { billing: new BillingService(dataSource, new NoBilling()), statements, subscription };
}

const pastDue = () => ({
  id: 'subscription-1',
  tenantId: TENANT,
  planCode: 'salon',
  status: 'past_due',
  quantity: 1,
  customerRef: 'cus_1',
  externalId: 'sub_1',
  trialEndsAt: null,
  currentPeriodEnd: null,
  pastDueSince: new Date(UNPAID),
  cancelAt: null,
});

describe('billing, against the installed time source', () => {
  afterEach(() => useTimeSource(systemTime));

  /*
   * The decision with the most riding on it: whether a business that has not
   * paid still has its product. Measured from the installed clock, so a
   * product that moves its time forward sees suspension arrive on the
   * fifteenth day exactly, and not a millisecond before.
   */
  it('suspends a business fifteen days after it went unpaid on the installed clock, and not a millisecond before', async () => {
    const clock = fixedTime(UNPAID + 15 * DAY - 1);
    useTimeSource(clock);

    const { billing } = oneSubscription(pastDue());

    await expect(billing.standingOf(TENANT)).resolves.toMatchObject({
      dunning: 'restrict',
      entitled: true,
    });

    clock.advance(1);

    await expect(billing.standingOf(TENANT)).resolves.toMatchObject({
      dunning: 'suspend',
      entitled: false,
    });
  });

  it('dates an unpaid invoice from the installed clock', async () => {
    useTimeSource(fixedTime(UNPAID));

    const { billing, subscription } = oneSubscription({ ...pastDue(), pastDueSince: null });

    await billing.settle({
      kind: 'invoice',
      eventId: 'evt_1',
      externalId: 'in_1',
      paid: false,
      subject: `tenant:${TENANT}`,
    });

    expect((subscription['pastDueSince'] as Date).getTime()).toBe(UNPAID);
  });

  /*
   * Raw statements, which no ORM subscriber sees: left to themselves the row's
   * times would come from the database's clock while everything around them
   * came from the process's.
   */
  it('writes the times of a usage record from the installed clock rather than the database', async () => {
    useTimeSource(fixedTime('2031-03-04T10:00:00.000Z'));

    const { billing, statements } = oneSubscription(pastDue());

    await billing.record(TENANT, 'sms_segment', '2031-03-04', 2);
    await billing.recount(TENANT, 'ticket', '2031-03-04', 7);
    await billing.reportUsage([TENANT]);

    const writes = statements.filter((statement) => /^\s*(INSERT|UPDATE)\b/.test(statement.sql));
    expect(writes).toHaveLength(3);

    for (const write of writes) {
      expect(write.sql).not.toMatch(/\bnow\(\)|CURRENT_TIMESTAMP/i);
      expect(write.parameters.at(-1)).toEqual(new Date('2031-03-04T10:00:00.000Z'));
    }

    // With no cut-off given, what is owed is everything up to the installed clock's day.
    const owed = statements.find((statement) => statement.sql.includes('"reported_at" IS NULL'));
    expect(owed?.parameters).toEqual([TENANT, '2031-03-04']);
  });
});
