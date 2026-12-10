import { describe, expect, it, vi } from 'vitest';
import {
  ConfigValidationError,
  baseEnvSchema,
  describeConfig,
  envBoolean,
  envDuration,
  envEnum,
  envInt,
  envList,
  envListenPort,
  envNumber,
  envOptionalSecret,
  envOptionalUrl,
  envPort,
  envSecret,
  envString,
  envText,
  envUrl,
  isSecretKey,
  loadConfig,
  redactConfig,
  redactUrl,
  validateConfig,
  z,
} from './index';

describe('envBoolean', () => {
  const schema = z.object({ FLAG: envBoolean(false) });

  it.each([
    ['true', true],
    ['TRUE', true],
    ['1', true],
    ['yes', true],
    ['on', true],
    ['false', false],
    ['FALSE', false],
    ['0', false],
    ['no', false],
    ['off', false],
    ['', false],
  ])('reads %s as %s', (input, expected) => {
    expect(loadConfig({ schema, source: { FLAG: input } }).FLAG).toBe(expected);
  });

  it('does not treat the string "false" as truthy — the classic Node config bug', () => {
    expect(loadConfig({ schema, source: { FLAG: 'false' } }).FLAG).toBe(false);
  });

  it('rejects a value that is not a boolean at all', () => {
    expect(() => loadConfig({ schema, source: { FLAG: 'maybe' } })).toThrow(ConfigValidationError);
  });

  it('applies the default when unset', () => {
    expect(loadConfig({ schema, source: {} }).FLAG).toBe(false);
  });
});

describe('envInt and envPort', () => {
  it('parses integers', () => {
    const schema = z.object({ N: envInt() });
    expect(loadConfig({ schema, source: { N: '42' } }).N).toBe(42);
  });

  it('rejects a non-numeric string rather than yielding NaN', () => {
    const schema = z.object({ N: envInt() });
    expect(() => loadConfig({ schema, source: { N: 'abc' } })).toThrow(ConfigValidationError);
  });

  it('rejects a float where an integer is required', () => {
    const schema = z.object({ N: envInt() });
    expect(() => loadConfig({ schema, source: { N: '1.5' } })).toThrow(ConfigValidationError);
  });

  it('bounds a port to the valid range', () => {
    const schema = z.object({ PORT: envPort(3000) });
    expect(loadConfig({ schema, source: { PORT: '3700' } }).PORT).toBe(3700);
    expect(() => loadConfig({ schema, source: { PORT: '70000' } })).toThrow();
    expect(() => loadConfig({ schema, source: { PORT: '0' } })).toThrow();
  });

  it('lets a listening port be 0, which asks the operating system for a free one', () => {
    const schema = z.object({ PORT: envListenPort(4817) });
    expect(loadConfig({ schema, source: {} }).PORT).toBe(4817);
    expect(loadConfig({ schema, source: { PORT: '0' } }).PORT).toBe(0);
    expect(() => loadConfig({ schema, source: { PORT: '-1' } })).toThrow();
    expect(() => loadConfig({ schema, source: { PORT: '65536' } })).toThrow();
  });
});

describe('envDuration', () => {
  const schema = z.object({ TTL: envDuration(0) });

  it.each([
    ['500ms', 500],
    ['30s', 30_000],
    ['15m', 900_000],
    ['2h', 7_200_000],
    ['7d', 604_800_000],
    ['1000', 1000],
  ])('reads %s as %dms', (input, expected) => {
    expect(loadConfig({ schema, source: { TTL: input } }).TTL).toBe(expected);
  });

  it('rejects an unknown unit', () => {
    expect(() => loadConfig({ schema, source: { TTL: '5 weeks' } })).toThrow();
  });
});

describe('envList', () => {
  it('splits, trims and drops empties', () => {
    const schema = z.object({ ORIGINS: envList() });
    expect(loadConfig({ schema, source: { ORIGINS: 'a.com, b.com ,,c.com' } }).ORIGINS).toEqual([
      'a.com',
      'b.com',
      'c.com',
    ]);
  });
});

describe('envString and envText', () => {
  it('refuses an empty default rather than building a schema that cannot pass', () => {
    /*
     * `z.string().min(1).default('')` substitutes the default and then fails
     * its own rule — so nothing complained until a deployment left the variable
     * unset, and then every request 500'd on a configuration that had been
     * described as optional all along.
     */
    expect(() => envString('')).toThrow(/envText/);
  });

  it('lets envText be empty, which is how a feature is switched off', () => {
    const schema = z.object({ LIVE_URL: envText() });

    expect(loadConfig({ schema, source: {} }).LIVE_URL).toBe('');
    expect(loadConfig({ schema, source: { LIVE_URL: 'wss://live.test' } }).LIVE_URL).toBe(
      'wss://live.test',
    );
  });

  it('still requires a non-empty value where one is required', () => {
    const schema = z.object({ NAME: envString() });

    expect(() => loadConfig({ schema, source: { NAME: '' } })).toThrow(ConfigValidationError);
    expect(loadConfig({ schema, source: { NAME: 'seatscope' } }).NAME).toBe('seatscope');
  });
});

describe('envSecret', () => {
  it('rejects a short secret, because a short secret is not a secret', () => {
    const schema = z.object({ KEY: envSecret(32) });
    expect(() => loadConfig({ schema, source: { KEY: 'tooshort' } })).toThrow(
      ConfigValidationError,
    );
    expect(loadConfig({ schema, source: { KEY: 'x'.repeat(32) } }).KEY).toHaveLength(32);
  });
});

describe('loadConfig', () => {
  const schema = z.object({
    SERVICE_NAME: envString(),
    PORT: envPort(3000),
    DATABASE_URL: envUrl(),
    MODE: envEnum(['a', 'b'], 'a'),
  });

  it('reports every problem at once, not just the first', () => {
    try {
      loadConfig({ schema, source: { PORT: 'nope', DATABASE_URL: 'not-a-url' } });
      expect.unreachable('should have thrown');
    } catch (error) {
      const err = error as ConfigValidationError;
      expect(err).toBeInstanceOf(ConfigValidationError);
      expect(err.issues.length).toBe(3);
      expect(err.issues.map((i) => i.path).sort()).toEqual([
        'DATABASE_URL',
        'PORT',
        'SERVICE_NAME',
      ]);
    }
  });

  it('names the offending variable in the message', () => {
    expect(() => loadConfig({ schema, source: {} })).toThrow(/SERVICE_NAME/);
  });

  it('returns a frozen object so configuration cannot drift at runtime', () => {
    const config = loadConfig({
      schema,
      source: { SERVICE_NAME: 'rota', DATABASE_URL: 'postgres://localhost:3710/rota' },
    });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('calls onLoaded with a redacted view', () => {
    const onLoaded = vi.fn();
    loadConfig({
      schema: z.object({ SERVICE_NAME: envString(), DB_PASSWORD: envString() }),
      source: { SERVICE_NAME: 'rota', DB_PASSWORD: 'supersecretvalue' },
      onLoaded,
    });
    expect(onLoaded).toHaveBeenCalledOnce();
    expect(onLoaded.mock.calls[0]?.[0]).toMatchObject({ SERVICE_NAME: 'rota' });
    expect(JSON.stringify(onLoaded.mock.calls[0]?.[0])).not.toContain('supersecretvalue');
  });
});

describe('a helper given no default', () => {
  // zod's own `default`, handed `undefined`, would make every one of these
  // optional: a missing DATABASE_URL would boot.
  const schema = z.object({
    FLAG: envBoolean(),
    COUNT: envInt(),
    PORT: envPort(),
    LISTEN: envListenPort(),
    RATIO: envNumber(),
    TTL: envDuration(),
    ADDRESS: envUrl(),
    MODE: envEnum(['a', 'b']),
    NAME: envString(),
  });

  it('requires its variable, and reports each one unset as "Required"', () => {
    const result = validateConfig(schema, {});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((issue) => issue.path).sort()).toEqual(
      ['ADDRESS', 'COUNT', 'FLAG', 'LISTEN', 'MODE', 'NAME', 'PORT', 'RATIO', 'TTL'].sort(),
    );
    expect(new Set(result.issues.map((issue) => issue.message))).toEqual(new Set(['Required']));
  });

  it('keeps the message a helper gives for a value it refuses', () => {
    const result = validateConfig(schema.pick({ FLAG: true }), { FLAG: 'maybe' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues[0]?.message).toMatch(/expected a boolean/);
  });
});

describe('a default', () => {
  it('is held to the checks a value that was set is held to', () => {
    const schema = z.object({ ADDRESS: envUrl('not an address') });
    expect(() => loadConfig({ schema, source: {} })).toThrow(ConfigValidationError);
  });

  it('goes through the same coercion', () => {
    const schema = z.object({ HOSTS: envList(['a', 'b']), NAME: envString('mortar') });
    expect(loadConfig({ schema, source: {} })).toEqual({ HOSTS: ['a', 'b'], NAME: 'mortar' });
  });
});

describe('validateConfig', () => {
  it('reports without throwing', () => {
    const result = validateConfig(z.object({ A: envString() }), {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues[0]?.path).toBe('A');
  });
});

describe('baseEnvSchema', () => {
  it('supplies sensible defaults', () => {
    const config = loadConfig({ schema: baseEnvSchema, source: { SERVICE_NAME: 'api' } });
    expect(config.NODE_ENV).toBe('development');
    expect(config.LOG_LEVEL).toBe('info');
  });
});

describe('redaction', () => {
  it('recognises secret-shaped key names', () => {
    for (const key of ['DB_PASSWORD', 'apiKey', 'JWT_SECRET', 'private_key', 'AUTH_TOKEN']) {
      expect(isSecretKey(key)).toBe(true);
    }
    for (const key of ['PORT', 'SERVICE_NAME', 'LOG_LEVEL']) {
      expect(isSecretKey(key)).toBe(false);
    }
  });

  it('keeps a short prefix so two secrets are distinguishable in a log', () => {
    const out = redactConfig({ API_SECRET: 'abcdefghijklmnop' });
    expect(out.API_SECRET).toBe('abcd***op (16 chars)');
  });

  it('fully masks a short secret', () => {
    expect(redactConfig({ TOKEN: 'abc' }).TOKEN).toBe('***');
  });

  it('walks nested objects', () => {
    const out = redactConfig({ db: { host: 'localhost', password: 'longsecretvalue' } });
    expect(out.db).toMatchObject({ host: 'localhost' });
    expect(JSON.stringify(out)).not.toContain('longsecretvalue');
  });

  it('strips the password from a connection string', () => {
    expect(redactUrl('postgres://user:hunter2@localhost:3710/db')).toContain('***');
    expect(redactUrl('postgres://user:hunter2@localhost:3710/db')).not.toContain('hunter2');
  });

  it('does not leak a malformed URL', () => {
    expect(redactUrl('::::')).toBe('<invalid url>');
  });
});

/**
 * The leak the key list could not see: a connection string's key names no
 * secret, and its password is one. Every product printed `DATABASE_URL` in full
 * on every boot — and in one, `SMTP_URL`'s password was the email provider's
 * API key.
 */
describe('a URL whose key names no secret', () => {
  it('keeps its scheme, user, host and path, and loses its password', () => {
    expect(redactConfig({ DATABASE_URL: 'postgres://app:hunter2@db:5432/rota' }).DATABASE_URL).toBe(
      'postgres://app:***@db:5432/rota',
    );
  });

  it('masks a password with no user in front of it', () => {
    expect(redactConfig({ REDIS_URL: 'redis://:hunter2@cache:6379/0' }).REDIS_URL).toBe(
      'redis://:***@cache:6379/0',
    );
  });

  it('masks every one in a list, and each one in a text', () => {
    const out = redactConfig({
      UPSTREAMS: ['https://a:one@x.example', 'https://y.example'],
      NOTE: 'primary postgres://p:two@a/db, replica postgres://r:three@b/db',
    });
    expect(out.UPSTREAMS).toEqual(['https://a:***@x.example', 'https://y.example']);
    expect(out.NOTE).toBe('primary postgres://p:***@a/db, replica postgres://r:***@b/db');
  });

  it('leaves a URL with nothing to hide as it is', () => {
    const out = redactConfig({
      SITE_URL: 'https://holdfast.example/en',
      MIRROR: 'https://reader@mirror.example/feed',
      PORT: 4400,
      ENABLED: true,
    });
    expect(out).toEqual({
      SITE_URL: 'https://holdfast.example/en',
      MIRROR: 'https://reader@mirror.example/feed',
      PORT: 4400,
      ENABLED: true,
    });
  });

  it('never reaches the boot banner', () => {
    const out = describeConfig({
      SMTP_URL: 'smtps://resend:re_live_abcdef123456@smtp.resend.com:465',
    });
    expect(out).toContain('smtps://resend:***@smtp.resend.com:465');
    expect(out).not.toContain('re_live_abcdef123456');
  });
});

describe('describeConfig', () => {
  it('renders an aligned, redacted boot banner', () => {
    const out = describeConfig({
      SERVICE_NAME: 'rota',
      PORT: 3700,
      DB_PASSWORD: 'longsecretvalue',
    });
    expect(out).toContain('SERVICE_NAME');
    expect(out).toContain('3700');
    expect(out).not.toContain('longsecretvalue');
  });
});

/**
 * The hole a substring list kept leaving, found by reading a boot banner.
 *
 * `MASTER_KEY` was printed in full by two products in this programme. The list
 * had `privatekey` and `apikey`, and neither is a substring of `master_key`.
 */
describe('keys that are not called secrets', () => {
  it('redacts anything whose name ends in key', () => {
    for (const key of [
      'MASTER_KEY',
      'SIGNING_KEY',
      'ENCRYPTION_KEY',
      'STORAGE_ACCESS_KEY',
      'key',
    ]) {
      expect(redactConfig({ [key]: 'aaaaaaaaaaaaaaaa' })[key]).not.toBe('aaaaaaaaaaaaaaaa');
    }
  });

  /* Over-broad on purpose: a redacted sort key costs a lookup, a printed
   * master key costs an incident. */
  it('over-redacts rather than guessing which keys are harmless', () => {
    expect(redactConfig({ PARTITION_KEY: 'orders-2026' }).PARTITION_KEY).not.toBe('orders-2026');
  });

  it('redacts a key named for its place in a rotation, the word in the middle', () => {
    for (const key of ['PII_KEY_NEXT', 'JWT_KEY_PREVIOUS', 'SIGNING_KEY_2', 'master-key-old']) {
      expect(redactConfig({ [key]: 'aaaaaaaaaaaaaaaa' })[key]).not.toBe('aaaaaaaaaaaaaaaa');
    }
  });

  it('leaves a name that merely contains the word alone', () => {
    expect(redactConfig({ KEY_PREFIX: 'rentbook' }).KEY_PREFIX).toBe('rentbook');
    expect(redactConfig({ KEYCLOAK_URL: 'https://id.example' }).KEYCLOAK_URL).toBe(
      'https://id.example',
    );
  });
});

describe('envOptionalSecret', () => {
  const schema = z.object({ KEY: envOptionalSecret(32) });

  it('reads an unset key as not configured', () => {
    expect(loadConfig({ schema, source: {} }).KEY).toBeUndefined();
  });

  it('reads an empty key, as a copied example file has it, as not configured', () => {
    expect(loadConfig({ schema, source: { KEY: '' } }).KEY).toBeUndefined();
  });

  it('holds a configured key to the length of a secret', () => {
    expect(loadConfig({ schema, source: { KEY: 'x'.repeat(32) } }).KEY).toBe('x'.repeat(32));
    expect(() => loadConfig({ schema, source: { KEY: 'short' } })).toThrow(ConfigValidationError);
  });
});

describe('envOptionalUrl', () => {
  const schema = z.object({ ADDRESS: envOptionalUrl() });

  it('reads an unset key as not configured', () => {
    expect(loadConfig({ schema, source: {} }).ADDRESS).toBeUndefined();
  });

  it('reads an empty key, as a copied example file has it, as not configured', () => {
    expect(loadConfig({ schema, source: { ADDRESS: '' } }).ADDRESS).toBeUndefined();
  });

  it('holds a configured key to being an address', () => {
    expect(loadConfig({ schema, source: { ADDRESS: 'http://127.0.0.1:4817/clock' } }).ADDRESS).toBe(
      'http://127.0.0.1:4817/clock',
    );
    expect(() => loadConfig({ schema, source: { ADDRESS: 'not an address' } })).toThrow(
      ConfigValidationError,
    );
  });
});
