import { afterEach, describe, expect, it } from 'vitest';
import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import type { DataSource } from 'typeorm';
import { VoucherEntity } from './voucher.entity';
import { VouchersService } from './vouchers.service';

const TENANT = '11111111-1111-4111-8111-111111111111';
const VOUCHER = '22222222-2222-4222-8222-222222222222';

/** The moment the voucher under test runs out. */
const EXPIRY = Date.parse('2031-06-30T21:00:00.000Z');

/**
 * One voucher and its ledger, held in memory, behind just enough of TypeORM for
 * the service to run its own transactions over.
 *
 * What is under test is which clock the service asks, not PostgreSQL: the
 * lock, the constraint and the trigger have their own tests against the real
 * thing.
 */
function oneVoucher(expiresAt: number | null) {
  const voucher = {
    id: VOUCHER,
    tenantId: TENANT,
    code: 'ABCD-EFGH-JKLM',
    denomination: 'money',
    currency: 'RON',
    subject: null,
    issuedAmount: '20000',
    balance: '20000',
    expiresAt: expiresAt === null ? null : new Date(expiresAt),
    cancelledAt: null as Date | null,
    cancelledReason: null as string | null,
    holderId: null,
    holderName: null,
    boughtByName: null,
    note: null,
  };

  const entries: Array<{ kind: string; amount: string }> = [{ kind: 'issued', amount: '20000' }];
  const saved: Array<Record<string, unknown>> = [];
  const sweeps: Array<Record<string, unknown>> = [];

  const query = {
    setLock: () => query,
    where: () => query,
    andWhere: (_condition: string, parameters?: Record<string, unknown>) => {
      if (parameters) sweeps.push(parameters);
      return query;
    },
    getMany: async () => [voucher],
  };

  const vouchers = {
    createQueryBuilder: () => query,
    // Nothing else holds a code, so a freshly generated one is never taken.
    findOne: async (options: { where: { id?: string } }) =>
      options.where.id === undefined ? null : voucher,
    create: (row: object) => row,
    save: async (row: Record<string, unknown>) => {
      saved.push(row);
      return { ...row, id: VOUCHER };
    },
    update: async (_where: object, patch: object) => {
      Object.assign(voucher, patch);
    },
  };

  const ledger = {
    create: (row: object) => row,
    save: async (row: { kind: string; amount: string }) => {
      entries.push(row);
      return row;
    },
    find: async () => entries,
  };

  const manager = {
    getRepository: (target: unknown) => (target === VoucherEntity ? vouchers : ledger),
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
    service: new VouchersService({
      createQueryRunner: () => queryRunner,
    } as unknown as DataSource),
    voucher,
    entries,
    saved,
    sweeps,
  };
}

const spend = (service: VouchersService) =>
  service.redeem(TENANT, { voucherId: VOUCHER, amount: 5000, subject: 'order:1' });

describe('vouchers, against the installed time source', () => {
  afterEach(() => useTimeSource(systemTime));

  /*
   * The question a cashier is asking. With no `now` passed, the service reads
   * the installed clock — so a product that fixes or moves its time sees a
   * voucher run out at exactly its moment.
   */
  it('redeems up to the last millisecond before the expiry, and refuses at the expiry itself', async () => {
    const clock = fixedTime(EXPIRY - 1);
    useTimeSource(clock);

    const { service, entries } = oneVoucher(EXPIRY);

    await expect(spend(service)).resolves.toMatchObject({ balance: 15000 });
    expect(entries.at(-1)).toMatchObject({ kind: 'redeemed', amount: '5000' });

    clock.set(EXPIRY);

    await expect(spend(service)).rejects.toThrow('That voucher has expired.');
    expect(entries).toHaveLength(2);
  });

  it('dates the expiry of a voucher from the moment it is sold on the installed clock', async () => {
    // The thirty-first of January plus one month is the last day of February.
    useTimeSource(fixedTime('2031-01-31T10:00:00.000Z'));

    const { service, saved } = oneVoucher(null);

    await service.issue(TENANT, {
      denomination: 'money',
      amount: 20000,
      currency: 'RON',
      expiresAfterMonths: 1,
    });

    expect((saved[0]?.['expiresAt'] as Date).toISOString()).toBe('2031-02-28T10:00:00.000Z');
  });

  it('sweeps what has run out as of the installed clock', async () => {
    useTimeSource(fixedTime(EXPIRY));

    const { service, sweeps } = oneVoucher(EXPIRY);

    await service.expire(TENANT);

    const cutOff = sweeps.find((parameters) => 'now' in parameters)?.['now'] as Date;
    expect(cutOff.getTime()).toBe(EXPIRY);
  });

  it('stamps a cancellation with the installed clock', async () => {
    useTimeSource(fixedTime('2031-03-04T10:00:00.000Z'));

    const { service, voucher } = oneVoucher(null);

    await service.cancel(TENANT, VOUCHER, 'Sold by mistake');

    expect(voucher.cancelledAt?.toISOString()).toBe('2031-03-04T10:00:00.000Z');
  });
});
