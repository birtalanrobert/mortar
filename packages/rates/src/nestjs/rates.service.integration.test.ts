import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import { createTestDataSource } from '@birtalanrobert/database';
import { rate } from '@birtalanrobert/money/rates';
import type { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PublishedRate } from './published-rate.entity';
import { RatesService } from './rates.service';
import { ratesEntities, ratesMigrations } from './registry';

let dataSource: DataSource;

beforeAll(async () => {
  // The real migration, not `synchronize`: the column's default is the
  // migration's, and that is the default this test shows is not used.
  dataSource = await createTestDataSource(ratesEntities, { migrations: ratesMigrations });
});

afterAll(async () => {
  if (dataSource?.isInitialized) await dataSource.destroy();
});

afterEach(() => useTimeSource(systemTime));

describe('storing a rate', () => {
  it('dates the row from the installed time source, not the database’s clock', async () => {
    useTimeSource(fixedTime('2031-09-15T06:00:00Z'));

    const stored = await new RatesService(dataSource).record([
      rate('EUR', 'RON', '4.9772', { asOf: '2031-09-15', source: 'BNR' }),
    ]);

    expect(stored).toBe(1);
    const row = await dataSource
      .getRepository(PublishedRate)
      .findOneByOrFail({ source: 'BNR', base: 'EUR', quote: 'RON', asOf: '2031-09-15' });
    // The database's own clock says 2026 or later; a fixed 2031 can only have
    // come from the process.
    expect(row.createdAt).toEqual(new Date('2031-09-15T06:00:00Z'));
  });
});
