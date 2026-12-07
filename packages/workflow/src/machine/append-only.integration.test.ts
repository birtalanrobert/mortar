import { createTestDataSource } from '@birtalanrobert/database';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appendOnlySql, dropAppendOnlySql } from './log.entity';

/**
 * Append-only that also refuses deletion, exercised as the roles that matter.
 *
 * Through two ordinary roles rather than the test superuser: the application
 * one that serves requests, and the sweep one that alone may delete. A test run
 * as the superuser would prove only that a superuser can do anything.
 */
const TABLE = 'append_only_probe';
const APP = 'mortar_app_probe';
const SWEEP = 'mortar_sweep_probe';

let admin: DataSource;
let asApp: DataSource;
let asSweep: DataSource;

const connectAs = async (role: string) => {
  const dataSource = new DataSource({
    type: 'postgres',
    url: `postgres://${role}:${role}@localhost:3050/mortar_test`,
  });
  return dataSource.initialize();
};

beforeAll(async () => {
  admin = await createTestDataSource();
  for (const role of [APP, SWEEP]) {
    await admin.query(`DROP OWNED BY ${role}`).catch(() => undefined);
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${role}' NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  }

  await admin.query(`DROP TABLE IF EXISTS "${TABLE}"`);
  await admin.query(`CREATE TABLE "${TABLE}" ("id" int PRIMARY KEY, "body" text NOT NULL)`);
  for (const statement of appendOnlySql(TABLE, { refuseDelete: { sweepRole: SWEEP } })) {
    await admin.query(statement);
  }
  await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${TABLE}" TO ${APP}, ${SWEEP}`);

  asApp = await connectAs(APP);
  asSweep = await connectAs(SWEEP);
});

afterAll(async () => {
  for (const dataSource of [asApp, asSweep])
    if (dataSource?.isInitialized) await dataSource.destroy();
  for (const statement of dropAppendOnlySql(TABLE)) await admin.query(statement);
  await admin.query(`DROP TABLE IF EXISTS "${TABLE}"`);
  for (const role of [APP, SWEEP]) {
    await admin.query(`REVOKE USAGE ON SCHEMA public FROM ${role}`).catch(() => undefined);
    await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
  }
  await admin.destroy();
});

beforeEach(async () => {
  // As the sweep role, the only one that may.
  await asSweep.query(`DELETE FROM "${TABLE}"`);
  await asApp.query(`INSERT INTO "${TABLE}" ("id", "body") VALUES (1, 'written once')`);
});

describe('append-only, deletion included', () => {
  it('lets the application role add rows', async () => {
    await asApp.query(`INSERT INTO "${TABLE}" ("id", "body") VALUES (2, 'another')`);
    expect(await asApp.query(`SELECT count(*)::int AS n FROM "${TABLE}"`)).toEqual([{ n: 2 }]);
  });

  it('refuses the application role an update', async () => {
    await expect(asApp.query(`UPDATE "${TABLE}" SET "body" = 'rewritten'`)).rejects.toThrow(
      /append-only/,
    );
  });

  it('refuses the application role a delete', async () => {
    await expect(asApp.query(`DELETE FROM "${TABLE}" WHERE "id" = 1`)).rejects.toThrow(
      /only the role mortar_sweep_probe may delete/,
    );
    expect(await asApp.query(`SELECT count(*)::int AS n FROM "${TABLE}"`)).toEqual([{ n: 1 }]);
  });

  it('refuses the sweep role an update too: it may remove history, never rewrite it', async () => {
    await expect(asSweep.query(`UPDATE "${TABLE}" SET "body" = 'rewritten'`)).rejects.toThrow(
      /append-only/,
    );
  });

  it('lets the sweep role delete', async () => {
    await asSweep.query(`DELETE FROM "${TABLE}" WHERE "id" = 1`);
    expect(await asApp.query(`SELECT count(*)::int AS n FROM "${TABLE}"`)).toEqual([{ n: 0 }]);
  });

  it('still allows deletion by default, for the products that rely on cascading erasure', async () => {
    const statements = appendOnlySql('append_only_default_probe');
    expect(statements.join('\n')).not.toMatch(/BEFORE DELETE/);
  });
});
