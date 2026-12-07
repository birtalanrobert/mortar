import 'reflect-metadata';
import { Injectable, type INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DatabaseModule,
  DatabaseService,
  InjectDataSource,
  InjectDatabase,
  MORTAR_DATA_SOURCE,
  dataSourceToken,
} from './nest';
import { TEST_DATABASE_URL } from './testing';
import { isInTransaction, resolveManager, runInTransaction } from './transaction';

@Injectable()
class UsesThree {
  constructor(
    @InjectDataSource() readonly application: DataSource,
    @InjectDataSource('platform') readonly platform: DataSource,
    @InjectDatabase('sweep') readonly sweep: DatabaseService,
  ) {}
}

let app: INestApplicationContext;
let application: DataSource;
let platform: DataSource;
let sweep: DataSource;

const TABLE = 'connection_test_row';
const options = { url: TEST_DATABASE_URL, assertMigrations: false };

beforeAll(async () => {
  const module = await Test.createTestingModule({
    imports: [
      DatabaseModule.forRoot(options),
      DatabaseModule.forConnection('platform', options),
      DatabaseModule.forConnection('sweep', options),
    ],
    providers: [UsesThree],
  }).compile();
  app = module;
  await app.init();

  application = app.get(MORTAR_DATA_SOURCE);
  platform = app.get(dataSourceToken('platform'));
  sweep = app.get(dataSourceToken('sweep'));

  await application.query(`CREATE TABLE IF NOT EXISTS "${TABLE}" ("id" text PRIMARY KEY)`);
});

afterAll(async () => {
  await application?.query(`DROP TABLE IF EXISTS "${TABLE}"`);
  await app?.close();
});

beforeEach(async () => {
  await application.query(`TRUNCATE "${TABLE}"`);
});

const count = async (dataSource: DataSource) =>
  Number((await dataSource.query(`SELECT count(*)::int AS n FROM "${TABLE}"`))[0].n);

describe('named connections', () => {
  it('are three connections of their own, each injectable by name', () => {
    const uses = app.get(UsesThree);

    expect(uses.application).toBe(application);
    expect(uses.platform).toBe(platform);
    expect(uses.sweep.dataSource).toBe(sweep);
    expect(new Set([application, platform, sweep]).size).toBe(3);
    for (const dataSource of [application, platform, sweep]) {
      expect(dataSource.isInitialized).toBe(true);
    }
  });

  it('never hand one connection’s transaction to code that asked for another', async () => {
    await runInTransaction(application, async (manager) => {
      await manager.query(`INSERT INTO "${TABLE}" ("id") VALUES ('uncommitted')`);

      expect(isInTransaction(application)).toBe(true);
      expect(isInTransaction(platform)).toBe(false);
      expect(resolveManager(platform)).toBe(platform.manager);
      expect(resolveManager(sweep)).toBe(sweep.manager);

      // The platform connection is a different session: it cannot see a row
      // the application's transaction has not committed.
      expect(await count(platform)).toBe(0);
      expect(await manager.query(`SELECT count(*)::int AS n FROM "${TABLE}"`)).toEqual([{ n: 1 }]);
    });

    expect(await count(platform)).toBe(1);
  });

  it('commit or roll back a transaction opened on another connection on its own', async () => {
    await expect(
      runInTransaction(application, async (manager) => {
        await manager.query(`INSERT INTO "${TABLE}" ("id") VALUES ('application')`);

        // Opened inside the application's transaction, but a transaction of
        // the platform connection's own, not a savepoint of the application's.
        await runInTransaction(platform, async (inner) => {
          expect(inner).not.toBe(manager);
          expect(resolveManager(platform)).toBe(inner);
          expect(resolveManager(application)).toBe(manager);
          await inner.query(`INSERT INTO "${TABLE}" ("id") VALUES ('platform')`);
        });

        throw new Error('the application’s work fails after the platform’s committed');
      }),
    ).rejects.toThrow(/fails after/);

    const ids = (await application.query(`SELECT "id" FROM "${TABLE}" ORDER BY "id"`)) as Array<{
      id: string;
    }>;
    expect(ids.map((row) => row.id)).toEqual(['platform']);
  });
});
