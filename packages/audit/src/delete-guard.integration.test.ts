import { createTestDataSource } from '@birtalanrobert/database';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLogEntry } from './entity';
import { auditDeleteGuardSql, auditMigrations } from './index';

/**
 * The audit trail can be neither rewritten nor removed by the application.
 *
 * Its own migration refuses updates from everybody; `auditDeleteGuardSql`
 * refuses deletion from everybody but the sweep role. Exercised as ordinary
 * roles, because the test superuser would get through either trigger's intent
 * by other means and prove nothing.
 */
const APP = 'mortar_audit_app_probe';
const SWEEP = 'mortar_audit_sweep_probe';

let admin: DataSource;
let asApp: DataSource;
let asSweep: DataSource;

const connectAs = (role: string) =>
  new DataSource({
    type: 'postgres',
    url: `postgres://${role}:${role}@localhost:3050/mortar_test`,
  }).initialize();

const insertEntry = (dataSource: DataSource, action: string) =>
  dataSource.query(`INSERT INTO "mortar_audit_log" ("action") VALUES ($1)`, [action]);

const actions = async () =>
  (
    (await admin.query(`SELECT "action" FROM "mortar_audit_log" ORDER BY "seq"`)) as Array<{
      action: string;
    }>
  ).map((row) => row.action);

beforeAll(async () => {
  admin = await createTestDataSource([AuditLogEntry], { migrations: auditMigrations });
  for (const role of [APP, SWEEP]) {
    await admin.query(`DROP OWNED BY ${role}`).catch(() => undefined);
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${role}' NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "mortar_audit_log" TO ${role}`);
    await admin.query(`GRANT USAGE ON SEQUENCE "mortar_audit_log_seq_seq" TO ${role}`);
  }
  for (const statement of auditDeleteGuardSql(SWEEP)) await admin.query(statement);

  asApp = await connectAs(APP);
  asSweep = await connectAs(SWEEP);
});

afterAll(async () => {
  for (const dataSource of [asApp, asSweep])
    if (dataSource?.isInitialized) await dataSource.destroy();
  await admin.query(`TRUNCATE "mortar_audit_log"`);
  for (const role of [APP, SWEEP]) {
    await admin.query(`DROP OWNED BY ${role}`).catch(() => undefined);
    await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
  }
  await admin.destroy();
});

describe('the audit log with its delete guard', () => {
  it('refuses the application role an update, as its migration always has', async () => {
    await insertEntry(asApp, 'invoice.issued');
    await expect(
      asApp.query(`UPDATE "mortar_audit_log" SET "action" = 'invoice.voided'`),
    ).rejects.toThrow(/append-only/);
  });

  it('refuses the application role a delete', async () => {
    await insertEntry(asApp, 'payment.recorded');
    await expect(
      asApp.query(`DELETE FROM "mortar_audit_log" WHERE "action" = 'payment.recorded'`),
    ).rejects.toThrow(/only the role mortar_audit_sweep_probe may delete/);
    expect(await actions()).toContain('payment.recorded');
  });

  it('lets the sweep role delete, and still not update', async () => {
    await insertEntry(asApp, 'guest.erased');
    await expect(
      asSweep.query(`UPDATE "mortar_audit_log" SET "action" = 'x' WHERE "action" = 'guest.erased'`),
    ).rejects.toThrow(/append-only/);

    await asSweep.query(`DELETE FROM "mortar_audit_log" WHERE "action" = 'guest.erased'`);
    expect(await actions()).not.toContain('guest.erased');
  });

  it('refuses a sweep role that is not an identifier, before any SQL is run', () => {
    expect(() => auditDeleteGuardSql("sweep'; DROP TABLE x; --")).toThrow(/Not a role name/);
  });
});
