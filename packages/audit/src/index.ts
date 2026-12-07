export { AuditLogEntry } from './entity';
export { REDACTED, computeChanges, redactMetadata, type Changes, type DiffOptions } from './diff';
export { AuditService, type AuditQuery, type RecordOptions } from './service';
export { AuditModule } from './nest';
export { CreateAuditLog1787656929609 } from './migrations/1787656929609-CreateAuditLog';

import { AuditLogEntry } from './entity';
import { CreateAuditLog1787656929609 } from './migrations/1787656929609-CreateAuditLog';
import { deleteGuardSql } from '@birtalanrobert/database';

/** Register alongside the project's own entities. */
export const auditEntities = [AuditLogEntry];

/** Register alongside the project's own migrations. */
export const auditMigrations = [CreateAuditLog1787656929609];

/**
 * Makes the audit log refuse deletion from every role but the sweep role.
 *
 * Its own migration already refuses updates, from everybody. Deletion is left
 * to the product, because the role that runs retention sweeps is the product's
 * to name: run these statements in one of its migrations, after the roles
 * exist. The audit trail can then be neither rewritten nor removed by the
 * application, and still be swept on the retention schedule.
 */
export function auditDeleteGuardSql(sweepRole: string): string[] {
  return deleteGuardSql('mortar_audit_log', { exceptRole: sweepRole });
}
