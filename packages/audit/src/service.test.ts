import { afterEach, describe, expect, it } from 'vitest';
import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import type { DataSource, EntityManager } from 'typeorm';
import type { AuditLogEntry } from './entity';
import { AuditService } from './service';

/**
 * Just enough of an entity manager to see what `record` would write.
 *
 * The database half — that the row keeps this time — is in the integration
 * suite; what is worth showing without one is which clock the time came from.
 */
const manager = {
  create: (_entity: unknown, values: Partial<AuditLogEntry>) => values,
  save: async (_entity: unknown, entry: Partial<AuditLogEntry>) => entry,
} as unknown as EntityManager;

const service = () => new AuditService({} as DataSource);

describe('when a recorded action happened', () => {
  afterEach(() => useTimeSource(systemTime));

  it('is the installed clock’s time, to the millisecond', async () => {
    /*
     * The trail is read to settle disputes about what happened first. A test
     * that fixes the time, or a local environment that moves it forward, has
     * to see entries stamped with the same "now" as the change they describe.
     */
    useTimeSource(fixedTime('2031-09-10T11:12:13.456Z'));

    const entry = await service().record({ action: 'booking.created' }, manager);

    expect(entry.occurredAt.toISOString()).toBe('2031-09-10T11:12:13.456Z');
  });

  it('is the caller’s time when the caller gives one', async () => {
    useTimeSource(fixedTime('2031-09-10T11:12:13.456Z'));
    const original = new Date('2024-02-29T08:00:00Z');

    const entry = await service().record(
      { action: 'booking.imported', occurredAt: original },
      manager,
    );

    expect(entry.occurredAt).toBe(original);
  });
});
