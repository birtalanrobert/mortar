/** The names that reach only the machine itself. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * A service address from configuration, checked once when a client is made.
 *
 * `https:` anywhere; plain `http:` only to this machine, which is where an
 * emulator listens. A credential sent over plain HTTP to another host can be
 * read on the way, and an address that should have been an emulator's but
 * points elsewhere is the mistake this refuses. A trailing slash is dropped,
 * so `…/v1/` and `…/v1` mean the same thing.
 */
export function serviceAddress(value: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} is not an address: ${value}`);
  }

  if (parsed.protocol === 'http:' && !LOOPBACK.has(parsed.hostname)) {
    throw new Error(
      `${name} may use plain http only on this machine (an emulator); use https for ${parsed.hostname}.`,
    );
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`${name} must be an http or https address: ${value}`);
  }

  return value.replace(/\/+$/, '');
}
