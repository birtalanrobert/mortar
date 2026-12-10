import { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deleteGuardSql } from './delete-guard';
import { createTestDataSource } from './testing';

/**
 * The guard against real roles, each connected as itself: a sweep role that
 * may delete, an application role that may not, and a parent row whose
 * deletion cascades into a guarded child table.
 *
 * Postgres runs a cascade as the owner of the child table, not as the role
 * that deleted the parent, so this is the case a check on `current_user` alone
 * gets wrong.
 */

const SWEEP = 'guard_sweep_role';
const APP = 'guard_app_role';

let owner: DataSource;
let sweep: DataSource;
let app: DataSource;

const connectAs = async (role: string) => {
  const connection = new DataSource({
    type: 'postgres',
    url: `postgres://${role}:${role}@localhost:3050/mortar_test`,
    synchronize: false,
  });
  return connection.initialize();
};

beforeAll(async () => {
  owner = await createTestDataSource([]);
  for (const statement of [
    `DROP TABLE IF EXISTS guard_probe_child`,
    `DROP TABLE IF EXISTS guard_probe_parent`,
    `DROP FUNCTION IF EXISTS guard_probe_child_delete_guard()`,
    `DROP ROLE IF EXISTS ${SWEEP}`,
    `DROP ROLE IF EXISTS ${APP}`,
  ]) {
    await owner.query(statement);
  }

  await owner.query(`CREATE ROLE ${SWEEP} LOGIN PASSWORD '${SWEEP}' NOSUPERUSER NOBYPASSRLS`);
  await owner.query(`CREATE ROLE ${APP} LOGIN PASSWORD '${APP}' NOSUPERUSER NOBYPASSRLS`);
  await owner.query(`CREATE TABLE guard_probe_parent (id int PRIMARY KEY)`);
  await owner.query(
    `CREATE TABLE guard_probe_child (
       id int PRIMARY KEY,
       parent_id int NOT NULL REFERENCES guard_probe_parent (id) ON DELETE CASCADE)`,
  );
  for (const statement of deleteGuardSql('guard_probe_child', { exceptRole: SWEEP })) {
    await owner.query(statement);
  }
  for (const role of [SWEEP, APP]) {
    await owner.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await owner.query(`GRANT SELECT, DELETE ON guard_probe_parent, guard_probe_child TO ${role}`);
  }

  sweep = await connectAs(SWEEP);
  app = await connectAs(APP);
});

beforeEach(async () => {
  await owner.query(`ALTER TABLE guard_probe_child DISABLE TRIGGER guard_probe_child_no_delete`);
  await owner.query(`DELETE FROM guard_probe_child`);
  await owner.query(`DELETE FROM guard_probe_parent`);
  await owner.query(`ALTER TABLE guard_probe_child ENABLE TRIGGER guard_probe_child_no_delete`);
  await owner.query(`INSERT INTO guard_probe_parent (id) VALUES (1), (2)`);
  await owner.query(`INSERT INTO guard_probe_child (id, parent_id) VALUES (10, 1), (20, 2)`);
});

afterAll(async () => {
  for (const connection of [sweep, app]) {
    if (connection?.isInitialized) await connection.destroy();
  }
  for (const statement of [
    `DROP TABLE IF EXISTS guard_probe_child`,
    `DROP TABLE IF EXISTS guard_probe_parent`,
    `DROP FUNCTION IF EXISTS guard_probe_child_delete_guard()`,
    `REVOKE USAGE ON SCHEMA public FROM ${SWEEP}, ${APP}`,
    `DROP ROLE IF EXISTS ${SWEEP}`,
    `DROP ROLE IF EXISTS ${APP}`,
  ]) {
    await owner.query(statement).catch(() => undefined);
  }
  if (owner?.isInitialized) await owner.destroy();
});

const children = async () =>
  (
    (await owner.query(`SELECT id FROM guard_probe_child ORDER BY id`)) as Array<{ id: number }>
  ).map((row) => row.id);

describe('the delete guard', () => {
  it('lets the sweep role delete from the guarded table', async () => {
    await sweep.query(`DELETE FROM guard_probe_child WHERE id = 10`);
    expect(await children()).toEqual([20]);
  });

  it('lets the sweep role’s delete of a parent cascade into the guarded table', async () => {
    await sweep.query(`DELETE FROM guard_probe_parent WHERE id = 1`);
    expect(await children()).toEqual([20]);
  });

  it('refuses the application role, directly and through a cascade', async () => {
    await expect(app.query(`DELETE FROM guard_probe_child WHERE id = 10`)).rejects.toThrow(
      /append-only/,
    );
    await expect(app.query(`DELETE FROM guard_probe_parent WHERE id = 1`)).rejects.toThrow(
      /append-only/,
    );
    expect(await children()).toEqual([10, 20]);
  });

  it('refuses the tables’ owner as well', async () => {
    await expect(owner.query(`DELETE FROM guard_probe_child WHERE id = 10`)).rejects.toThrow(
      /append-only/,
    );
  });
});
