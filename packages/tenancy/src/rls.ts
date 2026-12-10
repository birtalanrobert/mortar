import { runInTransaction, type TransactionOptions } from '@birtalanrobert/database';
import { requireTenantId } from '@birtalanrobert/context';
import type { DataSource, EntityManager, QueryRunner } from 'typeorm';

/** The Postgres session variable RLS policies read. */
export const TENANT_SETTING = 'mortar.tenant_id';

/**
 * Binds the tenant to the transaction's own connection.
 *
 * `SET LOCAL` is scoped to the current transaction and to the connection
 * running it. That is exactly why this must happen *inside* the transaction
 * and on its query runner: a value set on a different pooled connection
 * applies to nothing, and a value set without `LOCAL` would leak to whatever
 * request picks that connection up next — which in a multi-tenant system means
 * serving one tenant's rows to another.
 */
export async function bindTenantToTransaction(
  queryRunner: QueryRunner,
  tenantId: string,
): Promise<void> {
  // set_config's third argument is is_local; parameterised rather than
  // interpolated, because SET LOCAL does not accept bind parameters directly.
  await queryRunner.query(`SELECT set_config($1, $2, true)`, [TENANT_SETTING, tenantId]);
}

/** Reads the tenant currently bound to this connection. Diagnostic use. */
export async function currentBoundTenant(manager: EntityManager): Promise<string | undefined> {
  const rows = (await manager.query(`SELECT current_setting($1, true) AS tenant_id`, [
    TENANT_SETTING,
  ])) as Array<{ tenant_id: string | null }>;
  return rows[0]?.tenant_id || undefined;
}

/**
 * Runs work in a transaction with the tenant bound for row-level security.
 *
 * This is the safety net beneath the scoped repository, not a replacement for
 * it. The repository prevents an unscoped query from being *written*; RLS
 * prevents one from *returning another tenant's rows* if it is written anyway
 * — through raw SQL, a query builder, a third-party library, or a mistake.
 * Defence in depth, because a single missed `WHERE tenant_id = …` in a
 * multi-tenant system is a data breach rather than a bug.
 */
export async function runInTenantTransaction<T>(
  dataSource: DataSource,
  work: (manager: EntityManager) => Promise<T>,
  options: TransactionOptions & { tenantId?: string } = {},
): Promise<T> {
  const tenantId = options.tenantId ?? requireTenantId();

  return runInTransaction(dataSource, work, {
    ...options,
    onBegin: async (queryRunner) => {
      await bindTenantToTransaction(queryRunner, tenantId);
      if (options.onBegin) await options.onBegin(queryRunner);
    },
  });
}

/**
 * SQL enabling RLS on a table and adding the standard tenant policy.
 *
 * Emitted by migrations rather than executed here, so the policy lives in the
 * schema history where it can be reviewed and rolled back.
 *
 * `FORCE ROW LEVEL SECURITY` matters: without it, the table's owner bypasses
 * every policy — and the application role is very often also the owner in the
 * deployments these projects run on, which would make the whole thing
 * decorative.
 */
export function enableRlsSql(table: string, tenantColumn = 'tenant_id'): string[] {
  const policy = `${table}_tenant_isolation`;
  return [
    `ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY`,
    `DROP POLICY IF EXISTS "${policy}" ON "${table}"`,
    `CREATE POLICY "${policy}" ON "${table}"
       USING ("${tenantColumn}"::text = current_setting('${TENANT_SETTING}', true))
       WITH CHECK ("${tenantColumn}"::text = current_setting('${TENANT_SETTING}', true))`,
  ];
}

/** SQL removing the policy again, for a migration's `down`. */
export function disableRlsSql(table: string): string[] {
  return [
    `DROP POLICY IF EXISTS "${table}_tenant_isolation" ON "${table}"`,
    `ALTER TABLE "${table}" NO FORCE ROW LEVEL SECURITY`,
    `ALTER TABLE "${table}" DISABLE ROW LEVEL SECURITY`,
  ];
}

/**
 * The predefined roles PostgreSQL documents as able to gain superuser-level
 * access: reading or writing any file the server can, and running programs as
 * the server's operating-system user. None of them has `rolsuper`.
 */
const SUPERUSER_EQUIVALENT_ROLES = [
  'pg_execute_server_program',
  'pg_read_server_files',
  'pg_write_server_files',
];

export interface RlsEffectiveness {
  readonly effective: boolean;
  readonly reason?: string;
  readonly role: string;
  readonly isSuperuser: boolean;
  readonly bypassRls: boolean;
  /**
   * The tables the role owns, or owns through a role it is a member of, when
   * `refuseTableOwner` was asked for and there are some. Qualified with their
   * schema when it is not the current one.
   */
  readonly ownedTables?: readonly string[];
  /** The superuser, bypassing or server-access roles this role is a member of, when there are some. */
  readonly memberOf?: readonly string[];
}

export interface RlsCheckOptions {
  /**
   * Also refuse a role that owns tables, directly or as a member of the role
   * that owns them, in any schema.
   *
   * `FORCE ROW LEVEL SECURITY` makes policies apply to a table's owner, but the
   * owner may switch it off again — `ALTER TABLE … NO FORCE ROW LEVEL SECURITY`
   * needs no privilege beyond owning the table, and a member of the owning role
   * has the owner's rights. A product that wants its application role to be
   * unable to undo its own isolation connects as a role that owns nothing, and
   * asks this check to hold it to that. Off by default, so a product whose
   * application role creates its own tables is unaffected.
   */
  readonly refuseTableOwner?: boolean;
}

/**
 * Verifies that row-level security can actually apply to the connecting role.
 *
 * This exists because RLS fails **silently and completely** in two very
 * ordinary configurations:
 *
 * - The role is a **superuser**. Superusers bypass every policy, always, and
 *   `FORCE ROW LEVEL SECURITY` does not change that.
 * - The role has **BYPASSRLS**.
 * - The role is a **member** of a role that is either, or of one of the
 *   predefined roles PostgreSQL documents as able to gain superuser-level
 *   access (`pg_read_server_files`, `pg_write_server_files`,
 *   `pg_execute_server_program`). A member can use them and bypass every
 *   policy, so a role granted by mistake is as good as the superuser it was
 *   granted.
 *
 * In either case every policy is decorative, every query returns every
 * tenant's rows, and nothing anywhere reports a problem. Development databases
 * are very often created with a superuser, so an application can pass its
 * entire test suite with RLS doing nothing.
 *
 * Call this at boot in any environment that relies on RLS, and refuse to start
 * if it is not effective.
 */
export async function checkRlsEffective(
  dataSource: DataSource,
  options: RlsCheckOptions = {},
): Promise<RlsEffectiveness> {
  const rows = (await dataSource.query(
    `SELECT current_user AS role, rolsuper, rolbypassrls
       FROM pg_roles WHERE rolname = current_user`,
  )) as Array<{ role: string; rolsuper: boolean; rolbypassrls: boolean }>;

  const row = rows[0];
  if (!row) {
    return {
      effective: false,
      reason: 'Could not determine the current role.',
      role: 'unknown',
      isSuperuser: false,
      bypassRls: false,
    };
  }

  if (row.rolsuper) {
    return {
      effective: false,
      reason: `Role '${row.role}' is a superuser and bypasses all row-level security policies. Connect as a non-superuser role.`,
      role: row.role,
      isSuperuser: true,
      bypassRls: false,
    };
  }

  if (row.rolbypassrls) {
    return {
      effective: false,
      reason: `Role '${row.role}' has BYPASSRLS and is exempt from all policies.`,
      role: row.role,
      isSuperuser: false,
      bypassRls: true,
    };
  }

  /*
   * Membership, not only attributes. `pg_has_role(…, 'MEMBER')` is true for
   * any direct or indirect grant, inherited or not, with or without the right
   * to `SET ROLE`. A grant that can neither be inherited nor switched to gives
   * nothing, so refusing it too errs on the safe side; every other grant hands
   * over the role's powers one way or the other.
   */
  const privileged = (await dataSource.query(
    `SELECT rolname FROM pg_roles
      WHERE (rolsuper OR rolbypassrls OR rolname = ANY($1))
        AND rolname <> current_user
        AND pg_has_role(current_user, oid, 'MEMBER')
      ORDER BY rolname`,
    [SUPERUSER_EQUIVALENT_ROLES],
  )) as Array<{ rolname: string }>;

  if (privileged.length > 0) {
    const names = privileged.map((role) => role.rolname);
    return {
      effective: false,
      reason:
        `Role '${row.role}' is a member of ${names.map((name) => `'${name}'`).join(', ')}, ` +
        'a superuser, BYPASSRLS or server-access role whose powers it can use to bypass every policy. ' +
        'Revoke the membership.',
      role: row.role,
      isSuperuser: false,
      bypassRls: false,
      memberOf: names,
    };
  }

  if (options.refuseTableOwner) {
    const owned = (await dataSource.query(
      `SELECT CASE WHEN schemaname = current_schema() THEN tablename
                   ELSE schemaname || '.' || tablename END AS name
         FROM pg_tables
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
          AND schemaname NOT LIKE 'pg\\_%'
          AND pg_has_role(current_user, tableowner, 'MEMBER')
        ORDER BY schemaname, tablename`,
    )) as Array<{ name: string }>;

    if (owned.length > 0) {
      const names = owned.map((table) => table.name);
      return {
        effective: false,
        reason:
          `Role '${row.role}' owns ${names.length} table(s) (${names.slice(0, 5).join(', ')}` +
          `${names.length > 5 ? ', …' : ''}), itself or through a role it is a member of, ` +
          'and could switch their row-level security off. Connect as a role that owns nothing.',
        role: row.role,
        isSuperuser: false,
        bypassRls: false,
        ownedTables: names,
      };
    }
  }

  return { effective: true, role: row.role, isSuperuser: false, bypassRls: false };
}

/** Throws unless row-level security can apply. Call at boot. */
export async function assertRlsEffective(
  dataSource: DataSource,
  options: RlsCheckOptions = {},
): Promise<void> {
  const result = await checkRlsEffective(dataSource, options);
  if (!result.effective) {
    throw new Error(
      `Row-level security is not effective for this connection: ${result.reason} ` +
        `Every tenant isolation policy would be silently ignored.`,
    );
  }
}
