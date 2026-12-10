import { z } from 'zod';

/**
 * Coercion helpers for environment variables.
 *
 * Everything in `process.env` is a string, including `"false"` — which is
 * truthy, and which is the single most common configuration bug in Node
 * applications. These helpers exist so no project writes that bug again.
 *
 * Every default is a `prefault`: it is read as though it had been set, so it
 * passes through the same coercion and checks as a value from the environment.
 * zod's own `default` hands its value out untouched, and handed `undefined` it
 * would quietly turn a required variable into an optional one: a helper called
 * without a default means the variable is required, and stays so.
 */

/** A boolean from `true/false`, `1/0`, `yes/no`, `on/off`, case-insensitive. */
export const envBoolean = (defaultValue?: boolean) =>
  z
    .union([z.boolean(), z.string()])
    .transform((value, ctx) => {
      if (typeof value === 'boolean') return value;
      const normalized = value.trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
      if (['false', '0', 'no', 'off', ''].includes(normalized)) return false;
      ctx.issues.push({
        code: 'custom',
        message: `expected a boolean (true/false, 1/0, yes/no, on/off), received "${value}"`,
        input: value,
      });
      return z.NEVER;
    })
    .pipe(z.boolean())
    .prefault(defaultValue as boolean);

/** An integer, rejecting the silent NaN that Number("abc") produces. */
export const envInt = (defaultValue?: number) =>
  z
    .union([z.number(), z.string()])
    .transform((value, ctx) => {
      const parsed = typeof value === 'number' ? value : Number(value.trim());
      if (!Number.isInteger(parsed)) {
        ctx.issues.push({
          code: 'custom',
          message: `expected an integer, received "${String(value)}"`,
          input: value,
        });
        return z.NEVER;
      }
      return parsed;
    })
    .pipe(z.number().int())
    .prefault(defaultValue as number);

/** A TCP port. */
export const envPort = (defaultValue?: number) =>
  envInt(defaultValue).pipe(z.number().int().min(1).max(65535));

/**
 * A port to listen on, where `0` asks the operating system for a free one.
 *
 * Not `envPort`, which refuses `0` because a service that other things connect
 * to must be where they look for it. This is for a program that reports the
 * address it got, such as an emulator or a local agent started by a test suite
 * that must never collide with a copy already running on the fixed port.
 */
export const envListenPort = (defaultValue?: number) =>
  envInt(defaultValue).pipe(z.number().int().min(0).max(65535));

/** A number, integer or otherwise. */
export const envNumber = (defaultValue?: number) =>
  z
    .union([z.number(), z.string()])
    .transform((value, ctx) => {
      const parsed = typeof value === 'number' ? value : Number(value.trim());
      if (!Number.isFinite(parsed)) {
        ctx.issues.push({
          code: 'custom',
          message: `expected a number, received "${String(value)}"`,
          input: value,
        });
        return z.NEVER;
      }
      return parsed;
    })
    .pipe(z.number())
    .prefault(defaultValue as number);

/** A comma-separated list, trimmed, with empty entries dropped. */
export const envList = (defaultValue: string[] = []) =>
  z
    .union([z.array(z.string()), z.string()])
    .transform((value) =>
      Array.isArray(value)
        ? value
        : value
            .split(',')
            .map((entry) => entry.trim())
            .filter(Boolean),
    )
    .prefault(defaultValue);

/**
 * A duration in milliseconds, accepting either a plain number or a suffixed
 * string: `30s`, `15m`, `2h`, `7d`. Configuration is far more readable with
 * units, and this removes the arithmetic from every `.env` file.
 */
export const envDuration = (defaultValue?: number) =>
  z
    .union([z.number(), z.string()])
    .transform((value, ctx) => {
      if (typeof value === 'number') return value;
      const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/.exec(value.trim());
      if (!match) {
        ctx.issues.push({
          code: 'custom',
          message: `expected a duration such as "500ms", "30s", "15m", "2h" or "7d", received "${value}"`,
          input: value,
        });
        return z.NEVER;
      }
      const magnitude = Number(match[1]);
      const multipliers: Record<string, number> = {
        ms: 1,
        s: 1000,
        m: 60_000,
        h: 3_600_000,
        d: 86_400_000,
      };
      return magnitude * (multipliers[match[2] ?? 'ms'] ?? 1);
    })
    .pipe(z.number().nonnegative())
    .prefault(defaultValue as number);

/** A URL, validated so a malformed connection string fails at boot. */
export const envUrl = (defaultValue?: string) => z.url().prefault(defaultValue as string);

/**
 * The address of something that may not be configured: unset **or empty**
 * means absent, and the feature that talks to it says it is not connected. Set,
 * it must be a URL.
 *
 * The same reasoning as `envOptionalSecret`: an example configuration lists
 * every address, and a deployment that does without a system leaves its line
 * empty. `envUrl().optional()` refuses that empty value and stops the product
 * at start over a system nobody connected.
 */
export const envOptionalUrl = () =>
  z.preprocess((value) => (value === '' ? undefined : value), z.url().optional());

/** One of a fixed set of values. */
export const envEnum = <T extends readonly [string, ...string[]]>(
  values: T,
  defaultValue?: T[number],
) => z.enum(values).prefault(defaultValue as T[number]);

/**
 * A required non-empty string.
 *
 * An empty default is refused rather than accepted, because the schema it
 * built could never validate: the default was substituted and then failed the
 * `min(1)` it had just been given. Nothing said so until the variable was
 * actually left unset — which is a deployment, not a test — and then every
 * request failed validation at boot. `envText` is what an empty default means.
 */
export const envString = (defaultValue?: string) => {
  if (defaultValue === '') {
    throw new Error(
      'envString() cannot default to an empty string — it requires a non-empty one. Use envText() for a value that may be empty.',
    );
  }

  return defaultValue === undefined ? z.string().min(1) : z.string().min(1).prefault(defaultValue);
};

/**
 * A string that may be empty, which is how a feature is switched off.
 *
 * The distinction is worth a second function: `envString` is "this service does
 * not run without it", and this is "an address nobody published means the thing
 * behind it is not there". A live channel, an analytics endpoint, a support
 * address — each has a page that must render perfectly without one.
 */
export const envText = (defaultValue = '') => z.string().prefault(defaultValue);

/**
 * A secret: a required string with a minimum length, because a signing key of
 * eight characters is not a signing key.
 */
export const envSecret = (minLength = 32) =>
  z
    .string()
    .min(minLength, `must be at least ${minLength} characters — short secrets are not secrets`);

/**
 * A secret that may not be configured yet: unset **or empty** means absent,
 * and the feature that needs it says it is not configured. Set, it is held to
 * `envSecret`'s length.
 *
 * Empty is the point. An example configuration lists every secret with an
 * empty value, so a copied file has the key and no value; `envSecret().optional()`
 * accepts a missing key and refuses that empty one, and the product stops at
 * start over a feature nobody has switched on.
 */
export const envOptionalSecret = (minLength = 32) =>
  z.preprocess((value) => (value === '' ? undefined : value), envSecret(minLength).optional());

/** The variables essentially every service needs. */
export const baseEnvSchema = z.object({
  NODE_ENV: envEnum(['development', 'test', 'production'], 'development'),
  SERVICE_NAME: envString(),
  LOG_LEVEL: envEnum(['trace', 'debug', 'info', 'warn', 'error', 'fatal'], 'info'),
});

export { z };
