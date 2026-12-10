import { generateKeyPairSync } from 'node:crypto';
import {
  createServer,
  type Http2Server,
  type IncomingHttpHeaders,
  type ServerHttp2Stream,
} from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyJwt } from '../../jwt';
import { Http2Apns } from './http2.apns';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const NOW = new Date('2026-06-01T09:00:00Z');

/**
 * APNs, played by an HTTP/2 server on this machine and reached at an address
 * given in the options: what a deployment pointing pushes at an emulator does.
 * The request leaves the process over a real HTTP/2 connection.
 */
describe('a configured APNs host', () => {
  let server: Http2Server;
  let origin: string;
  const seen: Array<{ headers: IncomingHttpHeaders; body: string }> = [];

  beforeAll(async () => {
    server = createServer();
    server.on('stream', (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
      let body = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => (body += chunk));
      stream.on('end', () => {
        seen.push({ headers, body });

        if (String(headers[':path']).endsWith('/removed')) {
          stream.respond({
            ':status': 410,
            'apns-id': 'push-2',
            'content-type': 'application/json',
          });
          stream.end(JSON.stringify({ reason: 'Unregistered' }));
        } else {
          stream.respond({ ':status': 200, 'apns-id': 'push-1' });
          stream.end();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sends each push there, as Apple would receive it', async () => {
    const apns = new Http2Apns({
      privateKey: PEM,
      keyId: 'KEY1234567',
      teamId: 'TEAM123456',
      host: origin,
      now: () => NOW,
    });

    const results = await apns.send([
      { pushToken: 'device-1', topic: 'pass.test.loyalty', collapseId: 'pass.test.loyalty' },
      { pushToken: 'removed', topic: 'pass.test.loyalty' },
    ]);
    apns.close();

    expect(results).toEqual([
      { pushToken: 'device-1', status: 200, apnsId: 'push-1' },
      { pushToken: 'removed', status: 410, apnsId: 'push-2', reason: 'Unregistered' },
    ]);

    const first = seen.find((one) => one.headers[':path'] === '/3/device/device-1');
    expect(first?.headers).toMatchObject({
      ':method': 'POST',
      'apns-topic': 'pass.test.loyalty',
      'apns-push-type': 'background',
      'apns-priority': '5',
      'apns-collapse-id': 'pass.test.loyalty',
    });
    expect(first?.body).toBe('{}');

    const token = String(first?.headers.authorization).replace(/^bearer /, '');
    expect(verifyJwt(token, publicKey, 'ES256')?.claims).toMatchObject({ iss: 'TEAM123456' });
  });

  it('refuses a host that is not an address, at construction', () => {
    const options = { privateKey: PEM, keyId: 'KEY1234567', teamId: 'TEAM123456' };

    expect(() => new Http2Apns({ ...options, host: 'api.push.apple.com' })).toThrow(/APNs host/);
    expect(() => new Http2Apns({ ...options, host: 'localhost:4817' })).toThrow(/APNs host/);
  });

  it('refuses plain http to another machine, where the provider token could be read', () => {
    const options = { privateKey: PEM, keyId: 'KEY1234567', teamId: 'TEAM123456' };

    expect(() => new Http2Apns({ ...options, host: 'http://push.example.com' })).toThrow(
      /plain http only on this machine/,
    );
  });
});
