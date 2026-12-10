import { fixedTime, now, systemTime, useTimeSource, type FixedTime } from '@birtalanrobert/clock';
import { createTestDataSource } from '@birtalanrobert/database';
import type { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RecordingApns } from './apple/apns/port';
import { buildPkPass } from './apple/build';
import { passAuthenticationToken, verifyPassAuthenticationToken } from './apple/token';
import { verifyPkPass } from './apple/verify';
import {
  fetchPass,
  passesUpdatedSince,
  registerDevice,
  unregisterDevice,
  type PassRecord,
  type PassSource,
  type ProtocolOptions,
  type UpdatedSince,
} from './apple/webservice';
import { CreateWalletRegistrations1789700000000 } from './migrations/1789700000000-CreateWalletRegistrations';
import { WalletDeviceLog, WalletPushDelivery, WalletRegistration } from './nestjs/entities';
import { WalletRegistrationsService } from './nestjs/registrations.service';
import { sampleContent, testSigner, type TestSigner } from './testing';

/**
 * A pass updating itself, end to end, against the real registration tables:
 * a device registers, the card changes, the push goes to that device and no
 * other, the device asks what changed, fetches the pass, and finds the new
 * value in a pass that still satisfies every rule.
 *
 * The device is played by the protocol functions a controller would call, and
 * APNs by the recording client; everything between them is the real thing.
 */

const SECRET = 'a-deployment-secret-of-at-least-thirty-two-characters';
const TYPE = 'pass.test.loyalty';
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const CARD_A = 'a0000000-0000-4000-8000-00000000000a';
const CARD_B = 'b0000000-0000-4000-8000-00000000000b';

interface Card {
  record: PassRecord;
  tenantId: string;
  points: number;
  /** The update sequence this card last changed at: the tag, never a clock. */
  changedAt: number;
}

/** What a product supplies: its cards, and what each one says now. */
class Cards implements PassSource {
  private sequence = 0;
  readonly cards = new Map<string, Card>();

  constructor(private readonly signer: TestSigner) {}

  issue(serialNumber: string, tenantId: string, points: number): void {
    this.sequence += 1;
    this.cards.set(serialNumber, {
      record: {
        passTypeIdentifier: TYPE,
        serialNumber,
        tokenVersion: 1,
        updatedAt: now(),
        voided: false,
      },
      tenantId,
      points,
      changedAt: this.sequence,
    });
  }

  change(serialNumber: string, points: number): void {
    const card = this.cards.get(serialNumber)!;
    this.sequence += 1;
    card.points = points;
    card.changedAt = this.sequence;
    card.record.updatedAt = now();
  }

  find(passTypeIdentifier: string, serialNumber: string): Promise<PassRecord | null> {
    if (passTypeIdentifier !== TYPE) return Promise.resolve(null);
    return Promise.resolve(this.cards.get(serialNumber)?.record ?? null);
  }

  async build(pass: PassRecord): Promise<Buffer> {
    const card = this.cards.get(pass.serialNumber)!;
    const built = await buildPkPass(
      sampleContent({
        serialNumber: pass.serialNumber,
        primary: [
          {
            key: 'points',
            label: 'Points',
            value: String(card.points),
            changeMessage: '%@ points',
          },
        ],
        webService: {
          url: 'https://wallet.example/passes',
          authenticationToken: tokenFor(pass.serialNumber),
        },
      }),
      this.signer.material,
      { builtAt: now() },
    );
    return Buffer.from(built.bytes);
  }

  updatedSince(
    passTypeIdentifier: string,
    serialNumbers: readonly string[],
    since: string | undefined,
  ): Promise<UpdatedSince> {
    const after = since === undefined ? 0 : Number(since);
    return Promise.resolve({
      serialNumbers: serialNumbers.filter(
        (serial) => (this.cards.get(serial)?.changedAt ?? 0) > after,
      ),
      lastUpdated: String(this.sequence),
    });
  }
}

const tokenFor = (serialNumber: string) =>
  passAuthenticationToken(SECRET, { passTypeIdentifier: TYPE, serialNumber, version: 1 });

let dataSource: DataSource;
let signer: TestSigner;
let clock: FixedTime;
let cards: Cards;
let registrations: WalletRegistrationsService;
let apns: RecordingApns;
let protocol: ProtocolOptions;

beforeAll(async () => {
  dataSource = await createTestDataSource(
    [WalletRegistration, WalletPushDelivery, WalletDeviceLog],
    {
      migrations: [CreateWalletRegistrations1789700000000],
    },
  );
  signer = await testSigner();
});

beforeEach(async () => {
  await dataSource.getRepository(WalletPushDelivery).clear();
  await dataSource.getRepository(WalletRegistration).clear();

  clock = fixedTime('2026-06-01T09:00:00Z');
  useTimeSource(clock);

  cards = new Cards(signer);
  cards.issue(CARD_A, TENANT_A, 40);
  cards.issue(CARD_B, TENANT_B, 12);

  registrations = new WalletRegistrationsService(dataSource);
  apns = new RecordingApns();
  protocol = {
    source: cards,
    registrations,
    authorise: (pass, presented) =>
      presented !== null &&
      verifyPassAuthenticationToken(
        SECRET,
        {
          passTypeIdentifier: pass.passTypeIdentifier,
          serialNumber: pass.serialNumber,
          version: pass.tokenVersion,
        },
        presented,
      ),
  };
});

afterEach(() => {
  useTimeSource(systemTime);
});

afterAll(async () => {
  if (dataSource?.isInitialized) await dataSource.destroy();
});

const register = (device: string, serialNumber: string, token = tokenFor(serialNumber)) =>
  registerDevice(protocol, {
    deviceLibraryIdentifier: device,
    passTypeIdentifier: TYPE,
    serialNumber,
    pushToken: `push-${device}`,
    token,
  });

const askWhatChanged = (device: string, since: string | undefined) =>
  passesUpdatedSince(protocol, {
    deviceLibraryIdentifier: device,
    passTypeIdentifier: TYPE,
    since,
  });

describe('a pass that updates itself', () => {
  it('reaches the device holding it, and no device holding another restaurant’s card', async () => {
    expect((await register('phone-a', CARD_A)).status).toBe(201);
    expect((await register('phone-a', CARD_A)).status).toBe(200);
    expect((await register('phone-b', CARD_B)).status).toBe(201);

    // Installed: the device takes the current tag, and nothing has changed since.
    const installed = await askWhatChanged('phone-a', undefined);
    const tag = (installed.body as { lastUpdated: string }).lastUpdated;
    expect((await askWhatChanged('phone-a', tag)).status).toBe(204);
    const tagB = ((await askWhatChanged('phone-b', undefined)).body as { lastUpdated: string })
      .lastUpdated;

    clock.advance(60_000);
    cards.change(CARD_A, 46);
    await registrations.push(apns, [
      { passTypeIdentifier: TYPE, serialNumber: CARD_A, tenantId: TENANT_A },
    ]);

    // One silent push, to the one device holding the card.
    expect(apns.sent).toEqual([
      expect.objectContaining({ pushToken: 'push-phone-a', topic: TYPE }),
    ]);

    // The device asks which of its passes changed, and is told.
    const changed = await askWhatChanged('phone-a', tag);
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({ serialNumbers: [CARD_A] });

    // It fetches the pass and receives the new value, in a pass that is still valid.
    const fetched = await fetchPass(protocol, {
      passTypeIdentifier: TYPE,
      serialNumber: CARD_A,
      token: tokenFor(CARD_A),
      ifModifiedSince: undefined,
    });
    expect(fetched.status).toBe(200);
    const verdict = await verifyPkPass(fetched.bytes!, { trustedRoots: signer.trustedRoots });
    expect(verdict.problems).toEqual([]);
    expect(verdict.valid).toBe(true);
    expect(verdict.passJson).toMatchObject({
      serialNumber: CARD_A,
      storeCard: { primaryFields: [expect.objectContaining({ key: 'points', value: '46' })] },
    });

    // The other restaurant's card did not change, and its holder hears nothing.
    expect((await askWhatChanged('phone-b', tagB)).status).toBe(204);

    // The delivery is on record, under the restaurant whose card it was.
    const deliveries = await dataSource.getRepository(WalletPushDelivery).find();
    expect(deliveries).toEqual([
      expect.objectContaining({
        serialNumber: CARD_A,
        deviceLibraryIdentifier: 'phone-a',
        status: 200,
        tenantId: TENANT_A,
      }),
    ]);
  });

  it('refuses a device that presents another card’s token', async () => {
    expect((await register('phone-a', CARD_A, tokenFor(CARD_B))).status).toBe(401);
    expect(await registrations.devicesFor(TYPE, CARD_A)).toEqual([]);
  });

  it('forgets a device that deleted the card without saying so, at the next push', async () => {
    await register('phone-a', CARD_A);
    apns.unregister('push-phone-a');

    cards.change(CARD_A, 50);
    await registrations.push(apns, [
      { passTypeIdentifier: TYPE, serialNumber: CARD_A, tenantId: TENANT_A },
    ]);

    expect(await registrations.devicesFor(TYPE, CARD_A)).toEqual([]);
    const [delivery] = await dataSource.getRepository(WalletPushDelivery).find();
    expect(delivery).toMatchObject({ status: 410, reason: 'Unregistered' });

    // A device with nothing registered is told so, rather than "nothing changed".
    expect((await askWhatChanged('phone-a', undefined)).status).toBe(404);
  });

  it('stops pushing to a device that removed the card', async () => {
    await register('phone-a', CARD_A);

    const removed = await unregisterDevice(protocol, {
      deviceLibraryIdentifier: 'phone-a',
      passTypeIdentifier: TYPE,
      serialNumber: CARD_A,
      token: tokenFor(CARD_A),
    });
    expect(removed).toMatchObject({ status: 200, changed: true });

    cards.change(CARD_A, 51);
    await registrations.push(apns, [
      { passTypeIdentifier: TYPE, serialNumber: CARD_A, tenantId: TENANT_A },
    ]);
    expect(apns.sent).toEqual([]);
  });
});
