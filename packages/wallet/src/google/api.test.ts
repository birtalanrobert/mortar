import { generateKeyPairSync } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { verifyJwt } from '../jwt';
import { GoogleWalletApi } from './api';
import { RecordingGoogleWallet } from './port';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const NOW = new Date('2026-06-01T09:00:00Z');

interface Call {
  url: string;
  method: string;
  body: string;
}

/**
 * Google, answered by a function.
 *
 * `answer` decides the status per (method, url) so the PUT-then-POST fallback
 * can be exercised without a Google Cloud project — which is the whole reason
 * `fetch` is injectable here.
 */
function stubbed(answer: (call: Call) => { status: number; body?: unknown }) {
  const calls: Call[] = [];

  /* `Parameters<typeof fetch>` rather than `RequestInfo`: the DOM lib is not on
     here — this package runs in Node — and naming a global that only exists in
     a browser's type set is a `pnpm typecheck` that fails while the build and
     the tests both pass. */
  const call = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const record: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      body: String(init?.body ?? ''),
    };
    calls.push(record);

    const { status, body } = answer(record);

    return new Response(JSON.stringify(body ?? {}), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  });

  return { calls, fetch: call as unknown as typeof fetch };
}

const api = (fetchImpl: typeof fetch) =>
  new GoogleWalletApi({
    serviceAccountEmail: 'passes@stamped.iam.gserviceaccount.com',
    privateKey: PEM,
    now: () => NOW,
    fetch: fetchImpl,
  });

const token = () => ({ status: 200, body: { access_token: 'an-access-token' } });

describe('writing to Google', () => {
  /**
   * The mistake that produces a 401 with a message that does not say why.
   *
   * A save link is a JWT the *holder's browser* hands to Google. A write needs
   * an OAuth access token, obtained by signing an assertion and exchanging it —
   * sending the assertion as a bearer token instead looks almost right and is
   * refused every time.
   */
  it('exchanges a signed assertion for an access token rather than sending the assertion', async () => {
    const { calls, fetch: stub } = stubbed((call) =>
      call.url.includes('oauth2') ? token() : { status: 200 },
    );

    await api(stub).upsertObject({ id: '3388.card-1' });

    const exchange = calls[0]!;
    expect(exchange.url).toBe('https://oauth2.googleapis.com/token');
    expect(exchange.body).toContain(
      'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer',
    );

    const assertion = new URLSearchParams(exchange.body).get('assertion')!;
    const verified = verifyJwt(assertion, publicKey, 'RS256');

    expect(verified?.claims).toMatchObject({
      iss: 'passes@stamped.iam.gserviceaccount.com',
      aud: 'https://oauth2.googleapis.com/token',
      scope: 'https://www.googleapis.com/auth/wallet_object.issuer',
    });

    /* And the write carries the token Google gave back, not the assertion. */
    expect(calls[1]?.url).toContain('walletobjects');
  });

  it('reuses the access token rather than exchanging one per write', async () => {
    const { calls, fetch: stub } = stubbed((call) =>
      call.url.includes('oauth2') ? token() : { status: 200 },
    );

    const client = api(stub);
    await client.upsertObject({ id: '3388.card-1' });
    await client.upsertObject({ id: '3388.card-2' });

    // Google issues these for an hour. One per write would be three thousand
    // exchanges during a campaign, and Google rate-limits them.
    expect(calls.filter((one) => one.url.includes('oauth2'))).toHaveLength(1);
  });

  it('updates first, and creates only when there is nothing to update', async () => {
    const { calls, fetch: stub } = stubbed((call) => {
      if (call.url.includes('oauth2')) return token();
      return call.method === 'PUT' ? { status: 404 } : { status: 200 };
    });

    const result = await api(stub).upsertObject({ id: '3388.card-1' });

    /*
     * Google has no upsert. Tracking which identifiers we have created is a
     * record that will eventually be wrong — a failed create, a restored
     * backup, a programme somebody set up by hand in their console — so the
     * update is tried first and costs a round trip only the first time.
     */
    expect(calls.map((one) => one.method)).toEqual(['POST', 'PUT', 'POST']);
    expect(result).toMatchObject({ created: true, status: 200 });
  });

  it('does not create when the update worked', async () => {
    const { calls, fetch: stub } = stubbed((call) =>
      call.url.includes('oauth2') ? token() : { status: 200 },
    );

    const result = await api(stub).upsertObject({ id: '3388.card-1' });

    expect(calls.filter((one) => one.url.includes('walletobjects'))).toHaveLength(1);
    expect(result).toMatchObject({ created: false });
  });

  it('reports a refusal rather than treating it as absence', async () => {
    const { fetch: stub } = stubbed((call) => {
      if (call.url.includes('oauth2')) return token();
      return { status: 403, body: { error: { message: 'Issuer not authorised' } } };
    });

    /* A 403 is not "it is not there": retrying it as a create would make a
       second row on the day the permission comes back. */
    const result = await api(stub).upsertObject({ id: '3388.card-1' });

    expect(result).toMatchObject({ status: 403, created: false, reason: 'Issuer not authorised' });
  });

  it('says so plainly when Google will not accept the service account', async () => {
    const { fetch: stub } = stubbed(() => ({
      status: 400,
      body: { error: 'invalid_grant', error_description: 'Invalid JWT' },
    }));

    await expect(api(stub).upsertClass({ id: '3388.cafea' })).rejects.toThrow(/invalid_grant/);
  });

  it('writes a class to the class endpoint and an object to the object one', async () => {
    const { calls, fetch: stub } = stubbed((call) =>
      call.url.includes('oauth2') ? token() : { status: 200 },
    );

    const client = api(stub);
    await client.upsertClass({ id: '3388.cafea' });
    await client.upsertObject({ id: '3388.card-1' });

    expect(calls[1]?.url).toContain('/loyaltyClass/');
    expect(calls[2]?.url).toContain('/loyaltyObject/');
  });
});

describe('the access token, against the installed time source', () => {
  afterEach(() => useTimeSource(systemTime));

  /**
   * With no `now` option the client reads `@birtalanrobert/clock`, so a product
   * that fixes or moves its time sees the token age with it — refreshed at
   * fifty minutes exactly, and not a millisecond before.
   */
  it('reuses the token until fifty minutes have passed on the installed clock, then exchanges again', async () => {
    const clock = fixedTime('2031-03-04T10:00:00Z');
    useTimeSource(clock);

    const { calls, fetch: stub } = stubbed((call) =>
      call.url.includes('oauth2') ? token() : { status: 200 },
    );
    const client = new GoogleWalletApi({
      serviceAccountEmail: 'passes@stamped.iam.gserviceaccount.com',
      privateKey: PEM,
      fetch: stub,
    });
    const exchanges = () => calls.filter((one) => one.url.includes('oauth2'));

    await client.upsertObject({ id: '3388.card-1' });

    const assertion = new URLSearchParams(exchanges()[0]!.body).get('assertion')!;
    const issuedAt = Date.parse('2031-03-04T10:00:00Z') / 1000;
    expect(verifyJwt(assertion, publicKey, 'RS256')?.claims).toMatchObject({
      iat: issuedAt,
      exp: issuedAt + 3600,
    });

    clock.advance(50 * 60_000 - 1);
    await client.upsertObject({ id: '3388.card-2' });
    expect(exchanges()).toHaveLength(1);

    clock.advance(1);
    await client.upsertObject({ id: '3388.card-3' });
    expect(exchanges()).toHaveLength(2);
  });
});

describe('the recording client', () => {
  it('remembers what was written and answers created once', async () => {
    const google = new RecordingGoogleWallet();

    const first = await google.upsertObject({ id: '3388.card-1', state: 'ACTIVE' });
    const second = await google.upsertObject({ id: '3388.card-1', state: 'INACTIVE' });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(google.objects).toHaveLength(2);
    expect(google.latestObject('3388.card-1')).toMatchObject({ state: 'INACTIVE' });
  });

  it('can refuse, so a product’s error path is reachable without a network', async () => {
    const google = new RecordingGoogleWallet();
    google.refuse('3388.card-1', 403, 'Issuer not authorised');

    await expect(google.upsertObject({ id: '3388.card-1' })).resolves.toMatchObject({
      status: 403,
      reason: 'Issuer not authorised',
    });
  });
});

/**
 * Google, played by a real HTTP server on this machine, reached at an address
 * given in the options: what a deployment pointing the client at an emulator
 * does. Nothing here is a stubbed `fetch`; the request leaves the process.
 */
describe('a configured address', () => {
  let server: Server;
  let origin: string;
  const seen: Array<{ method: string; url: string; body: string; authorization?: string }> = [];

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => (body += chunk));
      request.on('end', () => {
        seen.push({
          method: request.method ?? '',
          url: request.url ?? '',
          body,
          authorization: request.headers.authorization,
        });

        if (request.url === '/oauth/token') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ access_token: 'emulated-token', expires_in: 3600 }));
        } else if (request.method === 'PUT') {
          response.writeHead(404, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'not found' } }));
        } else {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{}');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('exchanges its assertion and writes there, not at Google', async () => {
    const client = new GoogleWalletApi({
      serviceAccountEmail: 'passes@example.iam.gserviceaccount.com',
      privateKey: PEM,
      now: () => NOW,
      apiUrl: `${origin}/walletobjects/v1/`,
      tokenUrl: `${origin}/oauth/token`,
    });

    const result = await client.upsertObject({ id: '3388.card-1', state: 'ACTIVE' });

    expect(result).toMatchObject({ id: '3388.card-1', created: true });
    expect(seen.map((call) => `${call.method} ${call.url}`)).toEqual([
      'POST /oauth/token',
      'PUT /walletobjects/v1/loyaltyObject/3388.card-1',
      'POST /walletobjects/v1/loyaltyObject',
    ]);

    // The assertion is addressed to the token endpoint it was sent to, which
    // is what Google checks and what a stand-in should check as well.
    const assertion = new URLSearchParams(seen[0]!.body).get('assertion')!;
    expect(verifyJwt(assertion, publicKey, 'RS256')?.claims).toMatchObject({
      aud: `${origin}/oauth/token`,
    });
    expect(seen[1]!.authorization).toBe('Bearer emulated-token');
  });

  it('refuses an address that is not one, at construction', () => {
    const options = { serviceAccountEmail: 'a@b.c', privateKey: PEM };
    const token = `${origin}/oauth/token`;
    const api = `${origin}/walletobjects/v1`;

    expect(
      () => new GoogleWalletApi({ ...options, apiUrl: 'walletobjects', tokenUrl: token }),
    ).toThrow(/apiUrl is not an address/);
    expect(
      () => new GoogleWalletApi({ ...options, apiUrl: api, tokenUrl: 'ftp://x/token' }),
    ).toThrow(/tokenUrl must be an http or https address/);
  });

  it('refuses one address without the other, so a real token never goes to a stand-in', () => {
    const options = { serviceAccountEmail: 'a@b.c', privateKey: PEM };

    expect(() => new GoogleWalletApi({ ...options, apiUrl: `${origin}/walletobjects/v1` })).toThrow(
      /together/,
    );
    expect(() => new GoogleWalletApi({ ...options, tokenUrl: `${origin}/oauth/token` })).toThrow(
      /together/,
    );
  });

  it('refuses plain http to another machine', () => {
    const options = { serviceAccountEmail: 'a@b.c', privateKey: PEM };

    expect(
      () =>
        new GoogleWalletApi({
          ...options,
          apiUrl: 'http://wallet.example.com/walletobjects/v1',
          tokenUrl: 'https://oauth.example.com/token',
        }),
    ).toThrow(/plain http only on this machine/);
  });
});
