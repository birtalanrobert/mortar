import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sealSecret } from './sealed';
import { TenantSecrets, type KeyWrapper } from './tenant-secrets';

/** A master key that wraps with AES-256-GCM, as `files`' `LocalMasterKey` does. */
function masterKey(keyId = 'local'): KeyWrapper {
  const key = randomBytes(32);
  return {
    keyId,
    wrap: async (dataKey) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(dataKey), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
    },
    unwrap: async (wrapped) => {
      const raw = Buffer.from(wrapped, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
    },
  };
}

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';

describe('TenantSecrets', () => {
  it('opens what it sealed, with the same tenant’s key', async () => {
    const secrets = new TenantSecrets(masterKey());
    const key = await secrets.createKey(A);

    const sealed = await secrets.seal(key, 'rk_test_restricted');
    expect(sealed).not.toContain('rk_test_restricted');
    expect(await secrets.open(key, sealed)).toBe('rk_test_restricted');
  });

  it('gives every tenant a key of its own', async () => {
    const secrets = new TenantSecrets(masterKey());
    const a = await secrets.createKey(A);
    const b = await secrets.createKey(B);

    expect(a.wrappedKey).not.toBe(b.wrappedKey);
    expect(a.tenantId).toBe(A);
    expect(a.keyId).toBe('local');
  });

  it('refuses to open one tenant’s secret with another tenant’s key', async () => {
    const secrets = new TenantSecrets(masterKey());
    const a = await secrets.createKey(A);
    const b = await secrets.createKey(B);

    const sealed = await secrets.seal(a, 'rk_test_of_restaurant_a');
    await expect(secrets.open(b, sealed)).rejects.toThrow();
  });

  it('refuses to open a secret as another tenant’s even under the same key', async () => {
    const secrets = new TenantSecrets(masterKey());
    const a = await secrets.createKey(A);
    const sealed = await secrets.seal(a, 'rk_test_of_restaurant_a');

    // The same wrapped key presented as tenant B's: the tenant bound to the
    // value does not match, so it does not open.
    await expect(secrets.open({ ...a, tenantId: B }, sealed)).rejects.toThrow();
  });

  it('refuses a value sealed without the tenant bound to it', async () => {
    const master = masterKey();
    const secrets = new TenantSecrets(master);
    const key = await secrets.createKey(A);
    const dataKey = await master.unwrap(key.wrappedKey);

    await expect(secrets.open(key, sealSecret('plain-sealed', dataKey))).rejects.toThrow();
  });

  it('refuses a key wrapped by a different master key, by name', async () => {
    const old = await new TenantSecrets(masterKey('2026-01')).createKey(A);
    const secrets = new TenantSecrets(masterKey('2027-01'));

    await expect(secrets.seal(old, 'x')).rejects.toThrow(/master key '2026-01'.*Rewrap/);
  });
});
