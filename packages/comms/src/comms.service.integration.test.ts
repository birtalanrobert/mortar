import { createHmac, randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import { createTestDataSource } from '@birtalanrobert/database';
import type { DataSource } from 'typeorm';
import { CommsService } from './comms.service';
import { parseMime } from './inbound/mime';
import { MessageLog } from './message-log.entity';
import { Suppression } from './suppression.entity';
import { CreateMessageLog1787813849846 } from './migrations/1787813849846-CreateMessageLog';
import { CreateSuppressions1790400000000 } from './migrations/1790400000000-CreateSuppressions';
import { AllowWhatsApp1791400000000 } from './migrations/1791400000000-AllowWhatsApp';
import { FallbackMessagePort } from './outbound/fallback';
import { NoopMessagePort, type Channel, type MessagePort } from './outbound/port';
import { WhatsAppRefused, NOT_ON_WHATSAPP } from './outbound/whatsapp';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SECRET = 'a-secret-that-is-at-least-thirty-two-characters';

let dataSource: DataSource;

beforeEach(async () => {
  dataSource ??= await createTestDataSource([MessageLog, Suppression], {
    // The real migration, not `synchronize`: the partial unique index is the
    // part that matters here and synchronize does not create it.
    migrations: [
      CreateMessageLog1787813849846,
      CreateSuppressions1790400000000,
      AllowWhatsApp1791400000000,
    ],
  });
  await dataSource.getRepository(MessageLog).clear();
  await dataSource.getRepository(Suppression).clear();
});

afterAll(async () => {
  if (dataSource?.isInitialized) await dataSource.destroy();
});

function service(ports: Partial<Record<Channel, MessagePort>> = {}) {
  return new CommsService(dataSource, {
    ports,
    inbound: { domain: 'in.example.com', secret: SECRET },
  });
}

const crlf = (lines: string[]) => lines.join('\r\n');

describe('sending', () => {
  it('records what the provider accepted', async () => {
    const email = new NoopMessagePort('email');
    const comms = service({ email });

    const log = await comms.send(
      { channel: 'email', to: 'ion@example.com', subject: 'Reminder', text: 'Two items left.' },
      { tenantId: TENANT, subject: 'request:1' },
    );

    // `accepted`, not `delivered`: the provider has taken it, and whether it
    // reached a person is a later webhook's news.
    expect(log.state).toBe('accepted');
    expect(log.providerMessageId).toBeTruthy();
    expect(email.sent).toHaveLength(1);
  });

  it('carries an attachment through to the provider', async () => {
    const email = new NoopMessagePort('email');
    const comms = service({ email });

    const log = await comms.send(
      {
        channel: 'email',
        to: 'firm@example.com',
        subject: 'Documents',
        text: 'Everything they sent.',
        attachments: [
          {
            filename: 'Ion_Popescu.zip',
            content: Buffer.alloc(1024),
            contentType: 'application/zip',
          },
        ],
      },
      { tenantId: TENANT, subject: 'request:1' },
    );

    expect(log.state).toBe('accepted');
    expect(email.sent[0]?.attachments).toHaveLength(1);
    // What was attached, not what it contained: the log is read by support, and
    // a client's filenames are not theirs to read.
    expect(log.metadata).toMatchObject({ attachments: 1, attachedBytes: 1024 });
  });

  it('refuses an attachment no mail server would take', async () => {
    const email = new NoopMessagePort('email');
    const comms = service({ email });

    const log = await comms.send(
      {
        channel: 'email',
        to: 'firm@example.com',
        text: 'x',
        attachments: [{ filename: 'huge.zip', content: Buffer.alloc(11 * 1024 * 1024) }],
      },
      { tenantId: TENANT, subject: 'request:1' },
    );

    /*
     * Refused here rather than at the provider.
     *
     * A receiving server bounces an oversized attachment silently and late,
     * which becomes "the firm never got it and nobody knows why". This fails
     * now, with a sentence the sender can act on — and nothing is handed to the
     * provider at all.
     */
    expect(log.state).toBe('failed');
    expect(log.detail).toContain('over the 10 MB limit');
    expect(email.sent).toHaveLength(0);
  });

  it('records a failure rather than throwing it at the caller', async () => {
    const broken: MessagePort = {
      channel: 'email',
      send: async () => {
        throw new Error('provider refused the domain');
      },
    };
    const comms = service({ email: broken });

    const log = await comms.send(
      { channel: 'email', to: 'ion@example.com', text: 'x' },
      { tenantId: TENANT, subject: 'request:1' },
    );

    // "Did my client get that reminder?" is a question a professional asks
    // after the fact, and only a log can answer it.
    expect(log.state).toBe('failed');
    expect(log.detail).toContain('provider refused');
  });

  it('says so when a channel has no provider at all', async () => {
    const comms = service({});

    const log = await comms.send({ channel: 'sms', to: '+40712345678', text: 'x' });

    expect(log.state).toBe('failed');
    expect(log.detail).toContain('No sms provider');
  });

  it('lets a caller with a choice ask before making the wrong one', async () => {
    /*
     * The question is which of two real options to take, not whether to try.
     *
     * Somebody with a mobile number and an email address on a deployment with
     * no text provider should receive an email, not a recorded failure — and
     * the caller cannot know that without asking, because the ports are the
     * deployment's business rather than the product's.
     */
    const comms = service({ email: new NoopMessagePort('email') });

    expect(comms.serves('email')).toBe(true);
    expect(comms.serves('sms')).toBe(false);

    // Not a substitute for `send`'s honesty: a caller with only a number still
    // sends on it, and the failure is still recorded.
    const log = await comms.send({ channel: 'sms', to: '+40712345678', text: 'x' });
    expect(log.state).toBe('failed');
  });

  it('keeps the segment count, because the ledger is debited by it', async () => {
    const sms: MessagePort = {
      channel: 'sms',
      send: async () => ({ acceptedAt: new Date(), providerMessageId: 'sm-1', segments: 3 }),
    };
    const comms = service({ sms });

    const log = await comms.send({ channel: 'sms', to: '+40712345678', text: 'a long message' });

    expect(log.segments).toBe(3);
  });
});

describe('a port that diverts to another channel', () => {
  /** Refuses the way Twilio does for a number that is not on WhatsApp. */
  const notOnWhatsApp: MessagePort = {
    channel: 'whatsapp',
    async send() {
      throw new WhatsAppRefused('not on WhatsApp', NOT_ON_WHATSAPP);
    },
  };

  it('records the channel that carried it, not the one asked for', async () => {
    const sms = new NoopMessagePort('sms');
    const comms = service({ whatsapp: new FallbackMessagePort(notOnWhatsApp, sms) });

    const log = await comms.send(
      { channel: 'whatsapp', to: '+40722000111', text: 'Tomorrow at ten.' },
      { tenantId: TENANT, subject: 'booking:1' },
    );

    // "Sent on WhatsApp" for a message that went by SMS is an answer to "why
    // was I billed for texts?" that happens to be wrong.
    expect(log.state).toBe('accepted');
    expect(log.channel).toBe('sms');
    expect(sms.sent).toHaveLength(1);
  });

  it('honours a refusal recorded against the channel it would divert to', async () => {
    const sms = new NoopMessagePort('sms');
    const comms = service({ whatsapp: new FallbackMessagePort(notOnWhatsApp, sms) });

    await comms.unsubscribe(TENANT, 'sms', '+40722000222');

    const log = await comms.send(
      { channel: 'whatsapp', to: '+40722000222', text: 'Tomorrow at ten.' },
      { tenantId: TENANT, subject: 'booking:2' },
    );

    /*
     * They replied STOP to a text message, and their refusal is recorded
     * against `sms`. Addressing the same number on WhatsApp must not be a way
     * round it, because we cannot promise which channel will carry it.
     */
    expect(log.state).toBe('discarded');
    expect(sms.sent).toHaveLength(0);
  });

  it('still sends when only an unrelated channel has been refused', async () => {
    const sms = new NoopMessagePort('sms');
    const comms = service({ whatsapp: new FallbackMessagePort(notOnWhatsApp, sms) });

    await comms.unsubscribe(TENANT, 'email', 'ion@example.com');

    const log = await comms.send(
      { channel: 'whatsapp', to: '+40722000333', text: 'Tomorrow at ten.' },
      { tenantId: TENANT, subject: 'booking:3' },
    );

    expect(log.state).toBe('accepted');
  });
});

describe('delivery receipts', () => {
  it('settles a message the provider later reports on', async () => {
    const comms = service({ email: new NoopMessagePort('email') });
    const sent = await comms.send(
      { channel: 'email', to: 'ion@example.com', text: 'x' },
      { tenantId: TENANT, subject: 'request:1' },
    );

    const settled = await comms.settle(sent.providerMessageId!, 'delivered');

    expect(settled?.state).toBe('delivered');
    expect(settled?.settledAt).not.toBeNull();
  });

  it('records a bounce with the provider’s words', async () => {
    const comms = service({ email: new NoopMessagePort('email') });
    const sent = await comms.send({ channel: 'email', to: 'wrong@example.com', text: 'x' });

    const settled = await comms.settle(sent.providerMessageId!, 'bounced', 'mailbox unavailable');

    expect(settled?.state).toBe('bounced');
    expect(settled?.detail).toBe('mailbox unavailable');
  });

  it('ignores a receipt for something it never sent', async () => {
    const comms = service({ email: new NoopMessagePort('email') });

    // It belongs to another environment sharing the provider account, and
    // inventing a row would put another system's messages in this one's log.
    expect(await comms.settle('someone-elses-id', 'delivered')).toBeUndefined();
  });
});

describe('receiving', () => {
  const forwarded = (to: string, providerId = 'msg-1') =>
    parseMime(
      crlf([
        'From: Ion Popescu <ion@example.com>',
        `To: ${to}`,
        'Subject: Extras de cont',
        `Message-ID: <${providerId}@example.com>`,
        'Content-Type: multipart/mixed; boundary="bnd"',
        '',
        '--bnd',
        'Content-Type: text/plain',
        '',
        'Atasat.',
        '--bnd',
        'Content-Type: application/pdf',
        'Content-Disposition: attachment; filename="extras.pdf"',
        '',
        'bytes',
        '--bnd--',
      ]),
    );

  it('routes a message sent to a minted address', async () => {
    const comms = service();
    const address = comms.inboundAddressFor('request-1')!;

    const result = await comms.receive(forwarded(address));

    expect(result.subject).toBe('request-1');
    expect(result.duplicate).toBe(false);
    expect(result.log.state).toBe('received');
  });

  it('finds our address among a forward’s other recipients', async () => {
    const comms = service();
    const address = comms.inboundAddressFor('request-1')!;

    const result = await comms.receive(forwarded(`contabil@example.com, ${address}`));

    expect(result.subject).toBe('request-1');
  });

  it('recognises a redelivery instead of doing the work twice', async () => {
    const comms = service();
    const address = comms.inboundAddressFor('request-1')!;

    await comms.receive(forwarded(address));
    const second = await comms.receive(forwarded(address));

    // Providers redeliver — that is how at-least-once works — and without this
    // a client's forwarded bank statement is attached three times.
    expect(second.duplicate).toBe(true);
    expect(await dataSource.getRepository(MessageLog).count()).toBe(1);
  });

  it('treats two different messages as different', async () => {
    const comms = service();
    const address = comms.inboundAddressFor('request-1')!;

    await comms.receive(forwarded(address, 'msg-1'));
    const second = await comms.receive(forwarded(address, 'msg-2'));

    expect(second.duplicate).toBe(false);
  });

  it('logs a message it cannot route rather than dropping it', async () => {
    const comms = service();

    const result = await comms.receive(forwarded('nobody@in.example.com'));

    // Someone will ask why a forwarded document never appeared, and "it went
    // to an address nobody issued" is an answer only a log can give.
    expect(result.subject).toBeUndefined();
    expect(result.log.state).toBe('discarded');
    expect(result.log.address).toBe('ion@example.com');
  });

  it('refuses a forged address', async () => {
    const comms = service();

    const result = await comms.receive(forwarded('docs+request-1.0000000000000000@in.example.com'));

    expect(result.log.state).toBe('discarded');
  });

  it('counts the attachments without storing the document', async () => {
    const comms = service();
    const address = comms.inboundAddressFor('request-1')!;

    const result = await comms.receive(forwarded(address));

    expect(result.log.metadata.attachments).toBe(1);
    // Inbound mail here is bank statements, and a log table is the last place
    // they should be when someone asks for an erasure.
    expect(JSON.stringify(result.log.metadata)).not.toContain('bytes');
  });
});

describe('history', () => {
  it('returns everything about one subject, newest first', async () => {
    const comms = service({ email: new NoopMessagePort('email') });
    await comms.send(
      { channel: 'email', to: 'a@example.com', text: 'first' },
      { tenantId: TENANT, subject: 'request:1' },
    );
    await comms.send(
      { channel: 'email', to: 'a@example.com', text: 'second' },
      { tenantId: TENANT, subject: 'request:1' },
    );
    await comms.send(
      { channel: 'email', to: 'b@example.com', text: 'other' },
      { tenantId: TENANT, subject: 'request:2' },
    );

    const history = await comms.history(TENANT, 'request:1');

    expect(history).toHaveLength(2);
  });
});

describe('without inbound configured', () => {
  it('mints no address and routes nothing', async () => {
    const comms = new CommsService(dataSource, {});

    expect(comms.inboundAddressFor('request-1')).toBeUndefined();
  });
});

describe('addresses that have said no', () => {
  const TENANT = '11111111-1111-4111-8111-111111111111';

  it('writes to a number that has refused once, because it may be switched off', async () => {
    /*
     * One failure is a telephone in a tunnel. Suppressing on the first would
     * silence a customer who was on an aeroplane, and they would never know.
     */
    const comms = service();

    await comms.recordRefusal(TENANT, 'sms', '+40722000001', 'unreachable');

    const sent = await comms.send(
      { channel: 'sms', to: '+40722000001', text: 'Reminder' },
      { tenantId: TENANT },
    );

    expect(sent.state).not.toBe('discarded');
  });

  it('stops after enough refusals, and says how many', async () => {
    const comms = service();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await comms.recordRefusal(TENANT, 'sms', '+40722000002', '21610: unsubscribed recipient');
    }

    const sent = await comms.send(
      { channel: 'sms', to: '+40722000002', text: 'Reminder' },
      { tenantId: TENANT },
    );

    /*
     * `discarded`, not `failed`. Nothing went wrong: we chose not to write to a
     * number that keeps refusing. A failure rate counting these would measure
     * the product obeying its own rules.
     */
    expect(sent.state).toBe('discarded');
    expect(sent.detail).toContain('refused 3 times');
    // The provider's own words, because "suppressed" is not something a
    // business can act on.
    expect(sent.detail).toContain('21610');
  });

  it('stops immediately when a person asks, and never resumes', async () => {
    const comms = service();

    await comms.unsubscribe(TENANT, 'sms', '+40722000003', 'STOP');

    const sent = await comms.send(
      { channel: 'sms', to: '+40722000003', text: 'Reminder' },
      { tenantId: TENANT },
    );

    expect(sent.state).toBe('discarded');
    expect(sent.detail).toContain('asked not to be contacted');

    // And a later refusal does not downgrade it to something that expires.
    await comms.recordRefusal(TENANT, 'sms', '+40722000003', 'unreachable');
    expect((await comms.suppressionFor(TENANT, 'sms', '+40722000003'))?.expiresAt).toBeNull();
  });

  it('is one business’s decision, not everybody’s', async () => {
    /*
     * A customer telling one salon to stop has not told the salon down the road
     * anything — and a shared list would reveal that the two share a customer.
     */
    const other = '22222222-2222-4222-8222-222222222222';
    const comms = service();

    await comms.unsubscribe(TENANT, 'sms', '+40722000004', 'STOP');

    expect(await comms.suppressionFor(other, 'sms', '+40722000004')).toBeNull();
  });

  it('lets a business put an address back', async () => {
    const comms = service();

    await comms.unsubscribe(TENANT, 'sms', '+40722000005', 'STOP');
    await comms.allowAgain(TENANT, 'sms', '+40722000005');

    expect(await comms.suppressionFor(TENANT, 'sms', '+40722000005')).toBeNull();
  });

  describe('by the installed clock', () => {
    afterEach(() => useTimeSource(systemTime));

    it('lets a refusal lapse at its expiry and not a millisecond before', async () => {
      const time = fixedTime('2031-06-02T10:00:00Z');
      useTimeSource(time);
      const comms = service();

      let refusal: Suppression | undefined;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        refusal = await comms.recordRefusal(TENANT, 'sms', '+40722000006', 'unreachable');
      }
      const expiresAt = refusal!.expiresAt!;

      time.set(expiresAt.getTime() - 1);
      expect(await comms.suppressionFor(TENANT, 'sms', '+40722000006')).not.toBeNull();

      time.set(expiresAt);
      expect(await comms.suppressionFor(TENANT, 'sms', '+40722000006')).toBeNull();
    });
  });
});

/**
 * What a person asks for, which no subject id can answer.
 *
 * `history` is "what happened about this booking"; one person's messages are
 * spread across every booking they ever made.
 */
describe('everything written to one address', () => {
  it('finds them across subjects, and nobody else’s', async () => {
    const comms = service({ email: new NoopMessagePort('email') });

    await comms.send(
      { channel: 'email', to: 'ana@example.com', text: 'one' },
      { tenantId: TENANT, subject: 'order:1' },
    );
    await comms.send(
      { channel: 'email', to: 'ana@example.com', text: 'two' },
      { tenantId: TENANT, subject: 'order:2' },
    );
    await comms.send(
      { channel: 'email', to: 'dan@example.com', text: 'three' },
      { tenantId: TENANT, subject: 'order:3' },
    );

    const sent = await comms.sentTo(TENANT, 'ana@example.com');

    expect(sent).toHaveLength(2);
    expect(sent.every((log) => log.address === 'ana@example.com')).toBe(true);
  });

  it('reads what was sent with no tenant apart from what a tenant sent', async () => {
    const comms = service({ email: new NoopMessagePort('email') });

    await comms.send({ channel: 'email', to: 'ana@example.com', text: 'your receipt' });
    await comms.send(
      { channel: 'email', to: 'ana@example.com', text: 'your tickets' },
      { tenantId: TENANT, subject: 'order:1' },
    );

    expect((await comms.sentTo(null, 'ana@example.com')).map((log) => log.tenantId)).toEqual([
      null,
    ]);
    expect((await comms.sentTo(TENANT, 'ana@example.com')).map((log) => log.tenantId)).toEqual([
      TENANT,
    ]);
  });
});

/**
 * Erasure, and the line it stops at.
 *
 * Two obligations pull against each other here and both are real: a person may
 * ask to be forgotten, and a business that was told "stop emailing me" has to
 * keep honouring that. So the log is emptied of them and the suppression is
 * not — which is the one piece of a person there is a continuing reason to
 * hold.
 */
describe('forgetting one address', () => {
  const rows = async () =>
    dataSource.getRepository(MessageLog).find({ order: { createdAt: 'ASC' } });

  it('empties the address and keeps the row', async () => {
    const comms = service({ email: new NoopMessagePort('email') });

    await comms.send(
      { channel: 'email', to: 'ana@example.com', subject: 'Your tickets', text: 'here' },
      { tenantId: TENANT, subject: 'order:1' },
    );

    expect(await comms.forget(TENANT, 'ana@example.com')).toBe(1);

    const [log] = await rows();

    /* A record saying a message was sent on a date is worth more than a gap
       where it used to be — and it can no longer say to whom. */
    expect(log).toMatchObject({ address: 'erased@invalid', heading: null, state: 'accepted' });
  });

  it('leaves everybody else alone', async () => {
    const comms = service({ email: new NoopMessagePort('email') });

    await comms.send({ channel: 'email', to: 'ana@example.com', text: 'x' }, { tenantId: TENANT });
    await comms.send({ channel: 'email', to: 'dan@example.com', text: 'y' }, { tenantId: TENANT });

    await comms.forget(TENANT, 'ana@example.com');

    expect((await rows()).map((log) => log.address)).toEqual(['erased@invalid', 'dan@example.com']);
  });

  it('does not reach into another business’s log', async () => {
    const comms = service({ email: new NoopMessagePort('email') });
    const other = '22222222-2222-4222-8222-222222222222';

    await comms.send({ channel: 'email', to: 'ana@example.com', text: 'x' }, { tenantId: other });

    expect(await comms.forget(TENANT, 'ana@example.com')).toBe(0);
    expect((await rows())[0]!.address).toBe('ana@example.com');
  });

  it('forgets what was sent with no tenant, and nobody’s with one', async () => {
    const comms = service({ email: new NoopMessagePort('email') });

    await comms.send({ channel: 'email', to: 'ana@example.com', text: 'x' });
    await comms.send({ channel: 'email', to: 'ana@example.com', text: 'y' }, { tenantId: TENANT });

    expect(await comms.forget(null, 'ana@example.com')).toBe(1);

    expect((await rows()).map((log) => [log.tenantId, log.address])).toEqual([
      [null, 'erased@invalid'],
      [TENANT, 'ana@example.com'],
    ]);
  });

  it('takes the provider’s word on a failure with it, which may repeat the address', async () => {
    const comms = service({ email: new NoopMessagePort('email') });
    await comms.send({ channel: 'email', to: 'ana@example.com', text: 'x' }, { tenantId: TENANT });
    await dataSource.query(
      `UPDATE "mortar_message_log" SET "state" = 'failed',
              "detail" = '550 <ana@example.com>: mailbox unavailable'`,
    );

    await comms.forget(TENANT, 'ana@example.com');

    expect((await rows())[0]).toMatchObject({ address: 'erased@invalid', detail: null });
  });

  /**
   * The address stays on the suppression list, and that is the decision.
   *
   * Forgetting it is how an erased person ends up emailed again the next time
   * somebody imports a list.
   */
  it('keeps a refusal, because the refusal has to keep working', async () => {
    const comms = service({ email: new NoopMessagePort('email') });

    await comms.unsubscribe(TENANT, 'email', 'ana@example.com');
    await comms.forget(TENANT, 'ana@example.com');

    expect(await comms.suppressionFor(TENANT, 'email', 'ana@example.com')).toBeDefined();
  });
});

/**
 * And the other half of the same obligation: a schedule needs something that
 * runs.
 */
describe('keeping no address at all', () => {
  /** This run's key, generated here: a fingerprint is the product's HMAC, never a stored secret. */
  const KEY = randomBytes(32);
  const fingerprint = (address: string) =>
    createHmac('sha256', KEY).update(address.trim().toLowerCase()).digest('hex');
  const fingerprinted = (ports: Partial<Record<Channel, MessagePort>> = {}) =>
    new CommsService(dataSource, {
      ports,
      inbound: { domain: 'in.example.com', secret: SECRET },
      fingerprint,
    });
  /** Every value the two tables hold, as text, for asking whether an address is among them. */
  const everything = async () =>
    JSON.stringify([
      await dataSource.getRepository(MessageLog).find(),
      await dataSource.getRepository(Suppression).find(),
    ]);

  it('logs a fingerprint, never the address, and finds and forgets by the address', async () => {
    const comms = fingerprinted({ email: new NoopMessagePort('email') });

    const sent = await comms.send({ channel: 'email', to: 'Ana@Example.com', text: 'Hello' });

    expect(sent.address).toBe(fingerprint('ana@example.com'));
    expect(await everything()).not.toMatch(/ana@example\.com/i);
    // Asked by the address, as a caller has it; found by its fingerprint.
    expect((await comms.sentTo(null, 'ana@example.com')).map((row) => row.id)).toEqual([sent.id]);
    expect(await comms.forget(null, 'ana@example.com')).toBe(1);
    expect(
      (await dataSource.getRepository(MessageLog).findOneByOrFail({ id: sent.id })).address,
    ).toBe('erased@invalid');
  });

  it('strikes the address from the provider’s words, on a failure and on a bounce', async () => {
    const broken: MessagePort = {
      channel: 'email',
      send: async () => {
        throw new Error('550 5.1.1 <ana@example.com>: Recipient address rejected');
      },
    };
    const failed = await fingerprinted({ email: broken }).send({
      channel: 'email',
      to: 'ana@example.com',
      subject: 'For ana@example.com',
      text: 'x',
    });
    expect(failed.detail).toBe('550 5.1.1 <[address]>: Recipient address rejected');
    expect(failed.heading).toBe('For [address]');

    const comms = fingerprinted({ email: new NoopMessagePort('email') });
    const sent = await comms.send({ channel: 'email', to: 'ion@example.com', text: 'x' });
    const bounced = await comms.settle(
      sent.providerMessageId!,
      'bounced',
      'ion@example.com: mailbox unavailable',
    );
    expect(bounced?.detail).toBe('[address]: mailbox unavailable');
    expect(await everything()).not.toMatch(/(ana|ion)@example\.com/);
  });

  it('keeps an inbound sender as a fingerprint', async () => {
    const comms = fingerprinted();
    const to = comms.inboundAddressFor('request-9')!;

    const { log } = await comms.receive(
      parseMime(
        crlf([
          'From: Ion Popescu <ion@example.com>',
          `To: ${to}`,
          'Subject: Statement',
          'Message-ID: <fp-1@example.com>',
          'Content-Type: text/plain',
          '',
          'Attached.',
        ]),
      ),
    );

    expect(log.address).toBe(fingerprint('ion@example.com'));
    expect(await everything()).not.toMatch(/ion@example\.com/);
  });

  it('refuses, unsubscribes and allows again by the address, keeping only its fingerprint', async () => {
    const comms = fingerprinted({ sms: new NoopMessagePort('sms') });

    await comms.unsubscribe(TENANT, 'sms', '+40722000009', 'STOP from +40722000009');
    const stopped = await comms.send(
      { channel: 'sms', to: '+40722000009', text: 'Reminder' },
      { tenantId: TENANT },
    );
    expect(stopped.state).toBe('discarded');
    expect(await comms.suppressionFor(TENANT, 'sms', '+40722000009')).toEqual(
      expect.objectContaining({
        address: fingerprint('+40722000009'),
        detail: 'STOP from [address]',
      }),
    );

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await comms.recordRefusal(TENANT, 'sms', '+40722000010', '21610: +40722000010 unsubscribed');
    }
    const refused = await comms.send(
      { channel: 'sms', to: '+40722000010', text: 'Reminder' },
      { tenantId: TENANT },
    );
    expect(refused.state).toBe('discarded');
    expect(refused.detail).toContain('21610: [address] unsubscribed');
    expect(await everything()).not.toMatch(/4072200001[0-9]|4072200000[0-9]/);

    await comms.allowAgain(TENANT, 'sms', '+40722000009');
    expect(await comms.suppressionFor(TENANT, 'sms', '+40722000009')).toBeNull();
  });

  it('makes every fingerprint it is given again under a new key, the log’s and the suppressions’, leaving the rest', async () => {
    const comms = fingerprinted({ email: new NoopMessagePort('email') });
    const ana = await comms.send({ channel: 'email', to: 'ana@example.com', text: 'x' });
    const ion = await comms.send({ channel: 'email', to: 'ion@example.com', text: 'x' });
    await comms.unsubscribe(TENANT, 'email', 'ana@example.com', 'unsubscribed');

    const NEXT = randomBytes(32);
    const next = (address: string) =>
      createHmac('sha256', NEXT).update(address.trim().toLowerCase()).digest('hex');
    // Ion's address is one the product no longer holds: it gives no pair for it.
    expect(
      await comms.rekey([{ from: fingerprint('ana@example.com'), to: next('ana@example.com') }]),
    ).toEqual({ log: 1, suppressions: 1 });

    const after = new CommsService(dataSource, {
      ports: { email: new NoopMessagePort('email') },
      fingerprint: next,
    });
    expect((await after.sentTo(null, 'ana@example.com')).map((row) => row.id)).toEqual([ana.id]);
    expect(await after.suppressionFor(TENANT, 'email', 'ana@example.com')).toEqual(
      expect.objectContaining({ address: next('ana@example.com') }),
    );
    expect(await after.sentTo(null, 'ion@example.com')).toEqual([]);
    expect(
      (await dataSource.getRepository(MessageLog).findOneByOrFail({ id: ion.id })).address,
    ).toBe(fingerprint('ion@example.com'));
    expect(await comms.rekey([])).toEqual({ log: 0, suppressions: 0 });
  });

  it('refuses to rekey where addresses are kept as themselves', async () => {
    await expect(
      service({ email: new NoopMessagePort('email') }).rekey([{ from: 'a', to: 'b' }]),
    ).rejects.toThrow('Addresses are kept as themselves here: there is no fingerprint to rekey.');
  });

  it('keeps the address itself, and its words whole, when the product gives no fingerprint', async () => {
    const comms = service({ email: new NoopMessagePort('email') });
    const sent = await comms.send({
      channel: 'email',
      to: 'ana@example.com',
      subject: 'For ana@example.com',
      text: 'x',
    });

    expect(sent.address).toBe('ana@example.com');
    expect(sent.heading).toBe('For ana@example.com');
  });
});

describe('purging what is too old to keep', () => {
  const age = async (address: string, days: number) =>
    dataSource.query(
      `UPDATE "mortar_message_log" SET "created_at" = now() - ($2 || ' days')::interval
        WHERE "address" = $1`,
      [address, String(days)],
    );

  it('deletes what is past the date and nothing that is not', async () => {
    const comms = service({ email: new NoopMessagePort('email') });

    await comms.send({ channel: 'email', to: 'old@example.com', text: 'x' }, { tenantId: TENANT });
    await comms.send({ channel: 'email', to: 'new@example.com', text: 'y' }, { tenantId: TENANT });
    await age('old@example.com', 400);

    const deleted = await comms.purge(new Date(Date.now() - 200 * 86_400_000));

    expect(deleted).toBe(1);
    expect((await dataSource.getRepository(MessageLog).find()).map((log) => log.address)).toEqual([
      'new@example.com',
    ]);
  });

  it('is bounded, so a first run against years of history is short', async () => {
    const comms = service({ email: new NoopMessagePort('email') });

    for (const address of ['a@example.com', 'b@example.com', 'c@example.com']) {
      await comms.send({ channel: 'email', to: address, text: 'x' }, { tenantId: TENANT });
      await age(address, 400);
    }

    /* A sweep runs again until it returns zero, which is what the count is
       for. */
    expect(await comms.purge(new Date(), 2)).toBe(2);
    expect(await comms.purge(new Date(), 2)).toBe(1);
    expect(await comms.purge(new Date(), 2)).toBe(0);
  });
});
