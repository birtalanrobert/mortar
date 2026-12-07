import { createHash } from 'node:crypto';
import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import { ConflictError } from '@birtalanrobert/http';
import type { DataSource } from 'typeorm';
import { afterEach, describe, expect, it } from 'vitest';
import type { IdempotencyRecord } from './entity';
import { IdempotencyService, fingerprint } from './service';

describe('fingerprint', () => {
  it('is stable for identical payloads', () => {
    expect(fingerprint({ a: 1, b: 2 })).toBe(fingerprint({ a: 1, b: 2 }));
  });

  it('ignores key ordering, which JSON.stringify does not', () => {
    // A client serialising the same object twice can emit keys in a different
    // order; treating that as a different request would defeat the whole point.
    expect(fingerprint({ a: 1, b: 2 })).toBe(fingerprint({ b: 2, a: 1 }));
  });

  it('is stable through nesting', () => {
    expect(fingerprint({ o: { x: 1, y: 2 }, l: [1, 2] })).toBe(
      fingerprint({ l: [1, 2], o: { y: 2, x: 1 } }),
    );
  });

  it('differs when a value changes', () => {
    expect(fingerprint({ a: 1 })).not.toBe(fingerprint({ a: 2 }));
  });

  it('respects array order, which is meaningful', () => {
    expect(fingerprint([1, 2])).not.toBe(fingerprint([2, 1]));
  });

  it('ignores undefined properties, matching JSON transport', () => {
    expect(fingerprint({ a: 1, b: undefined })).toBe(fingerprint({ a: 1 }));
  });

  it('distinguishes null from absent', () => {
    expect(fingerprint({ a: null })).not.toBe(fingerprint({}));
  });

  it('handles scalars and empty bodies', () => {
    expect(fingerprint(undefined)).toBe(fingerprint(undefined));
    expect(fingerprint(null)).not.toBe(fingerprint(0));
    expect(fingerprint('')).not.toBe(fingerprint(null));
  });

  it('fingerprints a raw body by its bytes, alone or beside the route’s parameters', () => {
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    expect(fingerprint(image)).toBe(fingerprint(Buffer.from(image)));
    expect(fingerprint(image)).not.toBe(
      fingerprint(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 4])),
    );
    // The same bytes in any view of them are the same body.
    expect(fingerprint(new Uint8Array(image))).toBe(fingerprint(image));
    expect(fingerprint({ params: { id: '1' }, body: image })).not.toBe(
      fingerprint({ params: { id: '2' }, body: image }),
    );
  });

  it('never fingerprints a JSON body as a binary one', () => {
    // An object keyed as a Buffer's bytes are, which walking the Buffer used to produce.
    expect(fingerprint({ 0: 97, 1: 32 })).not.toBe(fingerprint(Buffer.from('a ')));
    // The bytes' digest itself, sent as a JSON string.
    const image = Buffer.from('a picture');
    const digest = createHash('sha256').update(image).digest('hex');
    expect(fingerprint(`bytes:${digest}`)).not.toBe(fingerprint(image));
  });

  it('fingerprints megabytes as quickly as they can be hashed', () => {
    // Four megabytes walked byte by byte as an object took longer than the test allows.
    const upload = Buffer.alloc(4 * 1024 * 1024, 7);
    const started = Date.now();
    expect(fingerprint(upload)).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('produces a sha256 hex digest', () => {
    expect(fingerprint({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });
});

/**
 * One key's row in place of the table, behind a data source that only opens
 * transactions. Enough to show what `begin` decides about time; what the
 * locking and the commit boundaries do against PostgreSQL is in
 * `service.integration.test.ts`.
 */
function oneKeyStore() {
  let row: IdempotencyRecord | null = null;

  const manager = {
    findOne: async () => row,
    remove: async () => {
      row = null;
    },
    create: (_entity: unknown, values: Partial<IdempotencyRecord>) => ({
      id: '00000000-0000-4000-8000-000000000001',
      ...values,
    }),
    save: async (_entity: unknown, record: IdempotencyRecord) => {
      row = record;
      return record;
    },
  };

  const dataSource = {
    createQueryRunner: () => ({
      manager,
      isTransactionActive: true,
      connect: async () => undefined,
      startTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      release: async () => undefined,
    }),
  } as unknown as DataSource;

  return { dataSource, row: () => row };
}

describe('a key, against the installed time source', () => {
  afterEach(() => useTimeSource(systemTime));

  it('replays a completed key until it expires, and lets it be claimed afresh at exactly that moment', async () => {
    const clock = fixedTime('2031-04-05T10:00:00Z');
    useTimeSource(clock);
    const store = oneKeyStore();
    const service = new IdempotencyService(store.dataSource, { ttlMs: 60 * 60_000 });

    expect(await service.begin('k1', 'orders', { a: 1 })).toMatchObject({ outcome: 'proceed' });
    expect(store.row()).toMatchObject({
      claimedAt: new Date('2031-04-05T10:00:00Z'),
      expiresAt: new Date('2031-04-05T11:00:00Z'),
    });
    Object.assign(store.row()!, { status: 'completed', responseStatus: 201, responseBody: '{}' });

    clock.set('2031-04-05T10:59:59.999Z');
    expect(await service.begin('k1', 'orders', { a: 1 })).toMatchObject({
      outcome: 'replay',
      status: 201,
    });

    clock.set('2031-04-05T11:00:00Z');
    expect(await service.begin('k1', 'orders', { a: 1 })).toMatchObject({ outcome: 'proceed' });
  });

  it('treats a claim as abandoned only once its lock timeout has passed', async () => {
    const clock = fixedTime('2031-04-05T10:00:00Z');
    useTimeSource(clock);
    const claims = new IdempotencyService(oneKeyStore().dataSource, { lockTimeoutMs: 5 * 60_000 });

    await claims.begin('k1', 'orders', { a: 1 });

    clock.advance(5 * 60_000);
    await expect(claims.begin('k1', 'orders', { a: 1 })).rejects.toBeInstanceOf(ConflictError);

    clock.advance(1);
    expect(await claims.begin('k1', 'orders', { a: 1 })).toMatchObject({ outcome: 'proceed' });
  });
});
