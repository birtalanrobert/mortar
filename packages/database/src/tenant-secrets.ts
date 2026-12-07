import { randomBytes } from 'node:crypto';
import { openSecret, sealSecret } from './sealed';

/**
 * The master key that wraps each tenant's own key.
 *
 * The shape of `MasterKeyPort` in `@birtalanrobert/files`, whose `LocalMasterKey`
 * — or a key management service behind the same three members — serves here
 * unchanged. Named again rather than imported because `files` depends on this
 * package, not the other way round.
 */
export interface KeyWrapper {
  readonly keyId: string;
  wrap(dataKey: Buffer): Promise<string>;
  unwrap(wrapped: string): Promise<Buffer>;
}

/** One tenant's key, wrapped by the master key. Stored with the tenant; useless without the master. */
export interface TenantKey {
  readonly tenantId: string;
  readonly keyId: string;
  readonly wrappedKey: string;
}

const KEY_BYTES = 32;

/**
 * Secrets sealed with a key that belongs to one tenant.
 *
 * Envelope encryption — a key per tenant, wrapped by one master key — with the
 * secret sealing this package already has. A provider credential a restaurant
 * typed in is sealed with that restaurant's key and opens only with it, so a
 * defect that hands one tenant's sealed value to another's code path yields an
 * error rather than a working credential. The tenant's id is bound to every
 * value as well, so even a key mistakenly shared between two tenants cannot
 * open one tenant's secret as the other's.
 *
 * Rotating the master key means rewrapping each tenant key, not resealing every
 * secret, which is the point of the envelope.
 */
export class TenantSecrets {
  constructor(private readonly master: KeyWrapper) {}

  /** A new key for a tenant, to be stored with it. */
  async createKey(tenantId: string): Promise<TenantKey> {
    const dataKey = randomBytes(KEY_BYTES);
    try {
      return { tenantId, keyId: this.master.keyId, wrappedKey: await this.master.wrap(dataKey) };
    } finally {
      dataKey.fill(0);
    }
  }

  /** Seals a value with the tenant's key. */
  async seal(key: TenantKey, plain: string): Promise<string> {
    return this.withKey(key, (dataKey) => sealSecret(plain, dataKey, contextOf(key.tenantId)));
  }

  /**
   * Opens a value sealed with the tenant's key, or throws.
   *
   * Throws for a value sealed for another tenant, under another key, or
   * tampered with — never returns something that is not the secret.
   */
  async open(key: TenantKey, sealed: string): Promise<string> {
    return this.withKey(key, (dataKey) => openSecret(sealed, dataKey, contextOf(key.tenantId)));
  }

  private async withKey<T>(key: TenantKey, use: (dataKey: Buffer) => T): Promise<T> {
    if (key.keyId !== this.master.keyId) {
      throw new Error(
        `The key of tenant ${key.tenantId} is wrapped by master key '${key.keyId}', ` +
          `not '${this.master.keyId}'. Rewrap it before using it.`,
      );
    }

    const dataKey = await this.master.unwrap(key.wrappedKey);
    try {
      if (dataKey.length !== KEY_BYTES) throw new Error('That is not a tenant key.');
      return use(dataKey);
    } finally {
      dataKey.fill(0);
    }
  }
}

function contextOf(tenantId: string): string {
  return `mortar-tenant:${tenantId}`;
}
