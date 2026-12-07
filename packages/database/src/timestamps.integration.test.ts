import { fixedTime, systemTime, useTimeSource, type FixedTime } from '@birtalanrobert/clock';
import { Column, Entity, type DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BaseEntity } from './entity';
import { createTestDataSource } from './testing';
import { CreatedAt } from './timestamps';

@Entity({ name: 'timestamp_test_row' })
class TimestampTestRow extends BaseEntity {
  @Column({ type: 'text' })
  name!: string;

  /** A column of its own name, as audit's `occurred_at` is. */
  @CreatedAt({ name: 'seen_at' })
  seenAt!: Date;
}

let dataSource: DataSource;
let time: FixedTime;

beforeAll(async () => {
  dataSource = await createTestDataSource([TimestampTestRow]);
});

afterAll(async () => {
  if (dataSource?.isInitialized) await dataSource.destroy();
});

beforeEach(async () => {
  time = fixedTime('2031-05-06T07:08:09.000Z');
  useTimeSource(time);
  await dataSource.getRepository(TimestampTestRow).clear();
});

afterEach(() => {
  useTimeSource(systemTime);
});

const reload = (id: string) => dataSource.getRepository(TimestampTestRow).findOneByOrFail({ id });

describe('row times', () => {
  it('are the time source’s, not the database’s, when a row is saved', async () => {
    const saved = await dataSource.getRepository(TimestampTestRow).save({ name: 'first' });
    const row = await reload(saved.id);

    // The database's own clock says 2026 or later; a fixed 2031 can only have
    // come from the process.
    expect(row.createdAt.toISOString()).toBe('2031-05-06T07:08:09.000Z');
    expect(row.updatedAt.toISOString()).toBe('2031-05-06T07:08:09.000Z');
    expect(row.seenAt.toISOString()).toBe('2031-05-06T07:08:09.000Z');
  });

  it('move `updatedAt` on a save, and leave `createdAt` where it was', async () => {
    const repository = dataSource.getRepository(TimestampTestRow);
    const saved = await repository.save({ name: 'first' });

    time.advance(60 * 60 * 1000);
    await repository.save({ ...saved, name: 'renamed' });
    const row = await reload(saved.id);

    expect(row.createdAt.toISOString()).toBe('2031-05-06T07:08:09.000Z');
    expect(row.updatedAt.toISOString()).toBe('2031-05-06T08:08:09.000Z');
  });

  it('move `updatedAt` on a query-builder update, which TypeORM would date with the database', async () => {
    const saved = await dataSource.getRepository(TimestampTestRow).save({ name: 'first' });

    time.advance(24 * 60 * 60 * 1000);
    await dataSource
      .createQueryBuilder()
      .update(TimestampTestRow)
      .set({ name: 'renamed' })
      .where('id = :id', { id: saved.id })
      .execute();

    expect((await reload(saved.id)).updatedAt.toISOString()).toBe('2031-05-07T07:08:09.000Z');
  });

  it('date a query-builder insert from the time source too', async () => {
    const result = await dataSource
      .createQueryBuilder()
      .insert()
      .into(TimestampTestRow)
      .values({ name: 'inserted' })
      .execute();
    const id = (result.identifiers[0] as { id: string }).id;

    expect((await reload(id)).createdAt.toISOString()).toBe('2031-05-06T07:08:09.000Z');
  });

  it('keep a creation time the caller set, as an import preserving history does', async () => {
    const saved = await dataSource
      .getRepository(TimestampTestRow)
      .save({ name: 'imported', createdAt: new Date('2020-01-01T00:00:00Z') });

    expect((await reload(saved.id)).createdAt.toISOString()).toBe('2020-01-01T00:00:00.000Z');
  });
});
