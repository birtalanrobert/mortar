/**
 * Makes a table refuse `DELETE` from every role but one.
 *
 * For records that must outlive the code that wrote them — orders, payments,
 * acknowledgements, an audit trail — where "append-only" has to mean deletion
 * too, not only edits. The one role allowed is the one that runs retention
 * sweeps: personal data still has to leave on schedule, and the law that
 * requires it does not wait for somebody to drop a trigger by hand.
 *
 * The check is on `current_user`, the role the statement runs as, so a sweep
 * connected as the named role deletes and the application role connected for
 * everything else cannot — including through a cascade from a parent row, which
 * is the point: a subject is erased by the sweep, not by whoever deletes it.
 * `TRUNCATE` is not a row operation and is governed by privilege instead: grant
 * it to no role that serves requests.
 */
export function deleteGuardSql(table: string, options: { readonly exceptRole: string }): string[] {
  const role = options.exceptRole;
  if (!/^[a-z_][a-z0-9_]*$/.test(role)) {
    throw new Error(
      `Not a role name: '${role}'. The sweep role is an unquoted lower-case identifier.`,
    );
  }
  if (!/^[a-z_][a-z0-9_]*$/.test(table)) {
    throw new Error(`Not a table name: '${table}'.`);
  }

  return [
    `CREATE OR REPLACE FUNCTION ${table}_delete_guard() RETURNS trigger AS $$
      BEGIN
        IF current_user = '${role}' THEN
          RETURN OLD;
        END IF;
        RAISE EXCEPTION '${table} is append-only; only the role ${role} may delete from it'
          USING ERRCODE = 'restrict_violation';
      END;
      $$ LANGUAGE plpgsql`,
    `DROP TRIGGER IF EXISTS ${table}_no_delete ON "${table}"`,
    `CREATE TRIGGER ${table}_no_delete
       BEFORE DELETE ON "${table}"
       FOR EACH ROW EXECUTE FUNCTION ${table}_delete_guard()`,
  ];
}

/** Undoes `deleteGuardSql`. */
export function dropDeleteGuardSql(table: string): string[] {
  return [
    `DROP TRIGGER IF EXISTS ${table}_no_delete ON "${table}"`,
    `DROP FUNCTION IF EXISTS ${table}_delete_guard()`,
  ];
}
