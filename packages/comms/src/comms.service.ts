import { now, nowMs } from '@birtalanrobert/clock';
import { resolveManager } from '@birtalanrobert/database';
import { IsNull, type DataSource, type EntityManager } from 'typeorm';
import { InboundAddress, type InboundAddressOptions } from './address';
import type { InboundMessage } from './inbound/message';
import { MessageLog } from './message-log.entity';
import { PushSubscription } from './push-subscription.entity';
import { Suppression } from './suppression.entity';
import { REFUSALS_BEFORE_SUPPRESSING, suppressionExpiry } from './suppression';
import {
  MAX_ATTACHMENT_BYTES,
  type Channel,
  type MessagePort,
  type OutboundMessage,
} from './outbound/port';
import { withoutAddresses } from './without-addresses';

export interface CommsServiceOptions {
  /** One per channel. A channel with no port cannot be sent on. */
  ports?: Partial<Record<Channel, MessagePort>>;
  /** Absent means this deployment does not accept inbound mail. */
  inbound?: InboundAddressOptions;
  /**
   * How an address is kept in the log and among the suppressions, for a
   * product that promises a copy of its database names nobody: a keyed
   * fingerprint — an HMAC under a key held outside the database — the same
   * every time for the same address. Every method still takes the address
   * itself, and finds what is kept by its fingerprint; the free text kept
   * beside it — a provider's word on a failure, a subject line — has every
   * address-shaped run struck out (`withoutAddresses`), since it can repeat the
   * address it is about. A row only ever holds a fingerprint, so a lookup reads
   * only rows written once this was set.
   *
   * Absent, an address is kept as itself, which is what answering "did they
   * get it?" from the log alone needs.
   */
  fingerprint?: (address: string) => string;
}

export interface ReceivedResult {
  /** What the message is about, if it could be routed. */
  subject?: string;
  /** True when this provider id has been handled before. */
  duplicate: boolean;
  log: MessageLog;
}

/**
 * Sending, receiving, and the record of both.
 *
 * Thin on purpose. Templates, locale and tone, quiet hours and the credit
 * ledger are Phase 5, and writing them now would be guessing at requirements
 * three projects away. What exists here is what the seam needs: somewhere to
 * hand a message, somewhere to route one that arrives, and a log that makes
 * both answerable afterwards.
 */
export class CommsService {
  private readonly ports: Partial<Record<Channel, MessagePort>>;
  private readonly fingerprint?: (address: string) => string;
  readonly addresses?: InboundAddress;

  constructor(
    private readonly dataSource: DataSource,
    options: CommsServiceOptions = {},
  ) {
    this.ports = options.ports ?? {};
    this.fingerprint = options.fingerprint;
    this.addresses = options.inbound ? new InboundAddress(options.inbound) : undefined;
  }

  private manager(manager?: EntityManager): EntityManager {
    return manager ?? resolveManager(this.dataSource);
  }

  /** An address as the log and the suppressions keep it: its fingerprint, where the product asked for one. */
  private kept(address: string): string {
    return this.fingerprint ? this.fingerprint(address) : address;
  }

  /** Free text as the log and the suppressions keep it: without addresses, beside a fingerprint. */
  private told(text: string): string;
  private told(text: string | null): string | null;
  private told(text: string | null): string | null {
    return this.fingerprint && text !== null ? withoutAddresses(text) : text;
  }

  /** The address a client can forward documents to for one subject. */
  inboundAddressFor(subject: string): string | undefined {
    return this.addresses?.mint(subject);
  }

  /**
   * Whether anything is configured that could carry this channel.
   *
   * For callers that hold a **choice** — somebody with both a mobile number and
   * an email address — rather than an obligation. Without this, a deployment
   * with no text provider records a failure for every such person, when an
   * email would have reached them; asking first turns that into a delivery.
   *
   * It is deliberately not a promise of delivery, and not a substitute for
   * `send`'s honesty. A caller with only one address still sends on it and
   * still gets the failure recorded, because "we tried and there was no way to
   * reach them" is a fact a business needs. This answers the narrower question
   * of which of two real options to take.
   */
  serves(channel: Channel): boolean {
    return this.ports[channel] !== undefined;
  }

  /**
   * A browser saying it will accept notifications.
   *
   * **Idempotent on the endpoint**, because the browser mints exactly one and a
   * PWA that reloads offers it again. A second row would send that person
   * everything twice, which is the fastest way to have push permission revoked.
   *
   * The subject is the product's own reference — an employee, a customer, a rep
   * — and moving an endpoint to a different subject is a real case: a shared
   * tablet somebody else signs into.
   */
  async subscribeToPush(
    input: {
      subject: string;
      endpoint: string;
      p256dh: string;
      auth: string;
      tenantId?: string;
      label?: string;
    },
    manager?: EntityManager,
  ): Promise<PushSubscription> {
    const repository = this.manager(manager).getRepository(PushSubscription);

    await repository.upsert(
      {
        subject: input.subject,
        endpoint: input.endpoint,
        p256dh: input.p256dh,
        auth: input.auth,
        tenantId: input.tenantId ?? null,
        label: input.label ?? null,
      },
      ['endpoint'],
    );

    return repository.findOneOrFail({ where: { endpoint: input.endpoint } });
  }

  /**
   * Forgetting a browser.
   *
   * Called when somebody turns notifications off, and called by the port when a
   * push service answers 410 — **the same operation for both**, because "they
   * asked us to stop" and "the browser has gone" leave the same row behind and
   * a product that only handled the first would accumulate the second for ever.
   */
  async unsubscribeFromPush(endpoint: string, manager?: EntityManager): Promise<void> {
    await this.manager(manager).getRepository(PushSubscription).delete({ endpoint });
  }

  /** Every browser this subject has agreed to be written to on. */
  async pushSubscriptionsFor(
    subject: string,
    manager?: EntityManager,
  ): Promise<PushSubscription[]> {
    return this.manager(manager)
      .getRepository(PushSubscription)
      .find({ where: { subject }, order: { createdAt: 'ASC' } });
  }

  /**
   * The keys that encrypt to an endpoint.
   *
   * Handed to `WebPushMessagePort` so the transport never learns who is
   * subscribed — it knows an address and the two keys for it, which is all a
   * transport should know.
   */
  async pushKeysFor(
    endpoint: string,
    manager?: EntityManager,
  ): Promise<{ p256dh: string; auth: string } | null> {
    const found = await this.manager(manager)
      .getRepository(PushSubscription)
      .findOne({ where: { endpoint } });

    return found ? { p256dh: found.p256dh, auth: found.auth } : null;
  }

  /**
   * Sends, and records the attempt either way.
   *
   * The log entry is written after the provider answers rather than before,
   * because what is worth recording is what happened. A row saying `accepted`
   * for a message the provider rejected is worse than no row: it is an answer
   * to "did they get it?" that happens to be wrong.
   */
  async send(
    message: OutboundMessage,
    context: { tenantId?: string; subject?: string } = {},
    manager?: EntityManager,
  ): Promise<MessageLog> {
    const repository = this.manager(manager).getRepository(MessageLog);
    const port = this.ports[message.channel];

    /**
     * Refused here rather than at the provider.
     *
     * An attachment over the limit is bounced by the receiving server, often
     * silently and always later — which turns into "the firm never got it and
     * nobody knows why". Failing now records a sentence the sender can act on.
     */
    const attached = (message.attachments ?? []).reduce(
      (total, file) => total + file.content.length,
      0,
    );

    if (attached > MAX_ATTACHMENT_BYTES) {
      return repository.save(
        repository.create({
          tenantId: context.tenantId ?? null,
          direction: 'outbound',
          channel: message.channel,
          subject: context.subject ?? null,
          address: this.kept(message.to),
          heading: this.told(message.subject ?? null),
          state: 'failed',
          detail:
            `Attachments total ${Math.round(attached / 1024 / 1024)} MB, ` +
            `over the ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB limit.`,
          settledAt: now(),
        }),
      );
    }

    /*
     * An address that has said no, before the provider is troubled.
     *
     * Checked here rather than by each caller, because "did this number refuse
     * last week?" is not a question a reminder scheduler should have to
     * remember to ask — and forgetting it costs money on every send and, at
     * scale, a sender identity.
     */
    if (context.tenantId) {
      /*
       * The channel asked for, and the one the port may divert to.
       *
       * A port that falls back — WhatsApp to SMS — would otherwise write to
       * somebody who replied STOP to a text, because their refusal is recorded
       * against `sms` and the message was addressed to `whatsapp`. Both are
       * checked, and either one stops it: we cannot promise which channel will
       * carry it, so we must honour the answer on both.
       */
      const stopped =
        (await this.suppressionFor(context.tenantId, message.channel, message.to, manager)) ??
        (port?.fallbackChannel
          ? await this.suppressionFor(context.tenantId, port.fallbackChannel, message.to, manager)
          : null);

      if (stopped) {
        return repository.save(
          repository.create({
            tenantId: context.tenantId,
            direction: 'outbound',
            channel: message.channel,
            subject: context.subject ?? null,
            address: this.kept(message.to),
            heading: this.told(message.subject ?? null),
            /*
             * `discarded`, not `failed`.
             *
             * Nothing went wrong and nobody should be alerted: we chose not to
             * write to somebody who asked us not to, or to a number that has
             * refused repeatedly. A failure rate that counted these would
             * measure the product obeying its own rules.
             */
            state: 'discarded',
            detail:
              stopped.reason === 'unsubscribed'
                ? 'They asked not to be contacted.'
                : this.told(
                    `That address has refused ${stopped.failures} times. ${stopped.detail ?? ''}`.trim(),
                  ),
            settledAt: now(),
          }),
        );
      }
    }

    if (!port) {
      return repository.save(
        repository.create({
          tenantId: context.tenantId ?? null,
          direction: 'outbound',
          channel: message.channel,
          subject: context.subject ?? null,
          address: this.kept(message.to),
          heading: this.told(message.subject ?? null),
          state: 'failed',
          detail: `No ${message.channel} provider is configured.`,
          settledAt: now(),
        }),
      );
    }

    try {
      const result = await port.send(message);

      return await repository.save(
        repository.create({
          tenantId: context.tenantId ?? null,
          direction: 'outbound',
          // What carried it, which is not always what was asked for: a port may
          // divert, and the log is the answer to "how did this reach them?".
          channel: result.channel ?? message.channel,
          subject: context.subject ?? null,
          providerMessageId: result.providerMessageId ?? null,
          address: this.kept(message.to),
          heading: this.told(message.subject ?? null),
          // `accepted`, not `delivered`. The provider has taken it; whether it
          // reached a person is a later webhook's news.
          state: 'accepted',
          segments: result.segments ?? null,
          // What was attached, not what it contained: the log is read by
          // support, and a client's filenames are not theirs to read.
          metadata: message.attachments?.length
            ? { attachments: message.attachments.length, attachedBytes: attached }
            : {},
        }),
      );
    } catch (error) {
      return repository.save(
        repository.create({
          tenantId: context.tenantId ?? null,
          direction: 'outbound',
          channel: message.channel,
          subject: context.subject ?? null,
          address: this.kept(message.to),
          heading: this.told(message.subject ?? null),
          state: 'failed',
          detail: this.told(error instanceof Error ? error.message : String(error)),
          settledAt: now(),
        }),
      );
    }
  }

  /**
   * Routes an inbound message and records that it arrived.
   *
   * Returns `duplicate` rather than throwing when the provider redelivers,
   * because redelivery is how at-least-once works and the caller's correct
   * response is to do nothing quietly.
   *
   * A message that cannot be routed is still logged — as `discarded`, with the
   * address it was sent to. Someone will eventually ask why a forwarded
   * document never appeared, and "it went to an address nobody issued" is an
   * answer only a log can give.
   */
  async receive(message: InboundMessage, manager?: EntityManager): Promise<ReceivedResult> {
    const repository = this.manager(manager).getRepository(MessageLog);
    const providerMessageId = message.providerMessageId ?? message.messageId ?? null;

    if (providerMessageId) {
      const seen = await repository.findOne({
        where: { direction: 'inbound', providerMessageId },
      });
      if (seen) {
        return { subject: seen.subject ?? undefined, duplicate: true, log: seen };
      }
    }

    const routed = this.addresses?.find([...message.to, ...message.cc]);

    const log = await repository.save(
      repository.create({
        direction: 'inbound',
        channel: 'email',
        subject: routed?.subject ?? null,
        providerMessageId,
        address: this.kept(message.from),
        heading: this.told(message.subject || null),
        state: routed ? 'received' : 'discarded',
        detail: routed ? null : 'No recognised recipient address.',
        // The body is never stored. A reminder is innocuous; inbound mail here
        // is bank statements, and a log table is the last place they should be
        // when someone asks for an erasure.
        metadata: {
          attachments: message.attachments.filter((file) => !file.inline).length,
          authentication: message.authentication ?? {},
        },
        settledAt: now(),
      }),
    );

    return { subject: routed?.subject, duplicate: false, log };
  }

  /**
   * Records what a provider later said about a message it accepted.
   *
   * Matched on the provider's id, which is the only identifier both sides
   * share. A receipt for something we have no record of is ignored rather than
   * inserted: it belongs to another environment sharing the provider account,
   * and inventing a row for it would put another system's messages in this
   * one's log.
   */
  async settle(
    providerMessageId: string,
    state: 'delivered' | 'bounced' | 'failed',
    detail?: string,
    manager?: EntityManager,
  ): Promise<MessageLog | undefined> {
    const repository = this.manager(manager).getRepository(MessageLog);

    const log = await repository.findOne({ where: { direction: 'outbound', providerMessageId } });
    if (!log) return undefined;

    await repository.update(
      { id: log.id },
      { state, detail: this.told(detail ?? null), settledAt: now() },
    );

    return repository.findOneOrFail({ where: { id: log.id } });
  }

  /** Everything sent or received about one subject, newest first. */
  async history(tenantId: string, subject: string, manager?: EntityManager): Promise<MessageLog[]> {
    return this.manager(manager)
      .getRepository(MessageLog)
      .find({ where: { tenantId, subject }, order: { createdAt: 'DESC' } });
  }

  /**
   * Everything written to one address, newest first.
   *
   * {@link history} answers "what happened about this booking"; this answers
   * "what have you ever sent *me*", which is the question a subject access
   * request asks and which no subject id can answer — one person's messages are
   * spread across every booking they ever made.
   *
   * Bounded, because an address with ten years of messages behind it is a
   * response nobody can read and a query nobody planned for.
   *
   * `tenantId` null reads what was sent with no tenant — the mail a product
   * sends to the person as such, which {@link forget} forgets the same way —
   * and nothing a tenant sent; a tenant's id reads that tenant's alone. Asked
   * by the address itself; where addresses are kept as fingerprints, each row
   * answers with the fingerprint.
   */
  async sentTo(
    tenantId: string | null,
    address: string,
    limit = 500,
    manager?: EntityManager,
  ): Promise<MessageLog[]> {
    return this.manager(manager)
      .getRepository(MessageLog)
      .find({
        where: { tenantId: tenantId === null ? IsNull() : tenantId, address: this.kept(address) },
        order: { createdAt: 'DESC' },
        take: limit,
      });
  }

  // ── Erasure, and throwing away what is too old to keep ───────────────────

  /**
   * Takes one person's address out of the log, and keeps the log.
   *
   * **The row survives and the address does not**, which is the same trade
   * `FilesService.erase` makes and for the same reason: a record saying a
   * message was sent on a date is worth more than a gap where it used to be,
   * and an erasure is about the person rather than about the fact that somebody
   * was written to. What is left says "an email about this booking was
   * delivered on the 4th" and cannot say to whom.
   *
   * Here rather than in each product, because every one of them will need it
   * the first time somebody asks to be forgotten — and a product deleting rows
   * out of this table for itself is a product that has to know which columns
   * hold a person, in a table it does not own.
   *
   * **Suppressions are deliberately untouched.** An address that said "stop"
   * has to keep being refused, and forgetting that is how an erased person ends
   * up emailed again the next time a venue imports a list. It is the one piece
   * of a person a business has a continuing obligation to hold.
   *
   * `tenantId` null forgets what was sent with no tenant: the mail a product
   * sends to the person as such — a verification, a receipt — rather than on a
   * business's behalf. The provider's word on a failure goes too, being free
   * text that can repeat the address it failed at.
   *
   * Returns how many rows were changed, so a caller can record the number in
   * its own audit trail rather than the address.
   */
  async forget(tenantId: string | null, address: string, manager?: EntityManager): Promise<number> {
    const repository = this.manager(manager).getRepository(MessageLog);

    /*
     * Replaced rather than nulled: the column is `NOT NULL`, and a placeholder
     * that is obviously not an address is easier to read six months later than
     * an empty string — which looks like a bug rather than a decision.
     */
    const result = await repository.update(
      { tenantId: tenantId === null ? IsNull() : tenantId, address: this.kept(address) },
      { address: 'erased@invalid', heading: null, detail: null },
    );

    return result.affected ?? 0;
  }

  /**
   * Deletes log rows older than a date, whoever they belong to.
   *
   * The other half of the same obligation: a published retention schedule needs
   * something that actually runs, and a message log is the table that grows
   * fastest and holds an address in every row. A product decides *how long* —
   * that is a promise it has published — and this does the deleting.
   *
   * Deleted rather than emptied, unlike {@link forget}: a row old enough to be
   * past its retention has nothing left worth keeping, and a table of hollowed
   * rows is a table that still grows for ever.
   *
   * Bounded by `limit` so a first run against years of history is a series of
   * short transactions rather than one that locks the table for a minute.
   * Returns what it deleted, so a sweep can run again until it returns zero.
   */
  async purge(before: Date, limit = 5_000, manager?: EntityManager): Promise<number> {
    const repository = this.manager(manager).getRepository(MessageLog);

    const doomed = await repository
      .createQueryBuilder('log')
      .select('log.id', 'id')
      .where('log.createdAt < :before', { before })
      .orderBy('log.createdAt', 'ASC')
      .limit(limit)
      .getRawMany<{ id: string }>();

    if (doomed.length === 0) return 0;

    const result = await repository.delete(doomed.map((row) => row.id));

    return result.affected ?? 0;
  }

  // ── A fingerprint's key replaced ─────────────────────────────────────────

  /**
   * Every fingerprint the log and the suppressions keep made again under a new
   * key — the product's key replaced, after it leaked or on a schedule.
   *
   * Only the product can make a fingerprint, so it gives each address it still
   * knows as a pair: its fingerprint under the old key, and under the new. A
   * row whose fingerprint is in no pair is left as it was, and no lookup under
   * the new key finds it again: an address the product no longer holds goes
   * with the row's retention, which is what forgetting it asks anyway. In the
   * caller's transaction; answered with how many rows of each moved.
   *
   * For a product keeping fingerprints alone: one keeping the addresses
   * themselves has no key to replace, and is refused rather than having its
   * addresses overwritten with whatever it passed.
   */
  async rekey(
    pairs: ReadonlyArray<{ readonly from: string; readonly to: string }>,
    manager?: EntityManager,
  ): Promise<{ readonly log: number; readonly suppressions: number }> {
    if (!this.fingerprint) {
      throw new Error('Addresses are kept as themselves here: there is no fingerprint to rekey.');
    }
    if (pairs.length === 0) return { log: 0, suppressions: 0 };
    const em = this.manager(manager);
    const from = pairs.map((pair) => pair.from);
    const to = pairs.map((pair) => pair.to);
    const moved = async (table: string): Promise<number> => {
      const [, count] = (await em.query(
        `UPDATE "${table}" AS kept SET "address" = pair."to"
           FROM unnest($1::text[], $2::text[]) AS pair("from", "to")
          WHERE kept."address" = pair."from"`,
        [from, to],
      )) as [unknown, number];
      return count;
    };
    return {
      log: await moved(em.getRepository(MessageLog).metadata.tableName),
      suppressions: await moved(em.getRepository(Suppression).metadata.tableName),
    };
  }

  // ── Addresses that have said no ──────────────────────────────────────────

  /**
   * The live suppression for an address, if there is one.
   *
   * An expired refusal is not one: people change telephones, and holding a
   * number for ever over one bad fortnight loses a customer nobody meant to
   * lose.
   */
  async suppressionFor(
    tenantId: string,
    channel: Channel,
    address: string,
    manager?: EntityManager,
  ): Promise<Suppression | null> {
    const found = await this.manager(manager)
      .getRepository(Suppression)
      .findOne({ where: { tenantId, channel, address: this.kept(address) } });

    if (!found) return null;
    if (found.expiresAt && found.expiresAt.getTime() <= nowMs()) return null;

    return found;
  }

  /**
   * Records that an address refused, and stops writing to it once it is clear.
   *
   * Counted rather than acted on immediately: one failure is a telephone
   * switched off, and suppressing on the first would silence a customer who was
   * on an aeroplane. The threshold and the hold are in `suppression.ts`.
   */
  async recordRefusal(
    tenantId: string,
    channel: Channel,
    address: string,
    detail?: string,
    manager?: EntityManager,
  ): Promise<Suppression> {
    const repository = this.manager(manager).getRepository(Suppression);
    const existing = await repository.findOne({
      where: { tenantId, channel, address: this.kept(address) },
    });

    if (!existing) {
      return repository.save(
        repository.create({
          tenantId,
          channel,
          address: this.kept(address),
          reason: 'refused',
          detail: this.told(detail ?? null),
          failures: 1,
          // Nothing is suppressed on the first refusal, so the hold starts only
          // once the count says the address is genuinely gone.
          expiresAt: new Date(0),
        }),
      );
    }

    /*
     * An unsubscribe is never downgraded to a refusal.
     *
     * They arrive in either order — a person replies STOP and their number is
     * later disconnected — and a refusal's ninety-day expiry would quietly
     * resume writing to somebody who asked us to stop.
     */
    if (existing.reason === 'unsubscribed') return existing;

    const failures = existing.failures + 1;

    await repository.update(
      { id: existing.id, tenantId },
      {
        failures,
        detail: this.told(detail ?? null) ?? existing.detail,
        expiresAt:
          failures >= REFUSALS_BEFORE_SUPPRESSING ? suppressionExpiry('refused') : new Date(0),
      },
    );

    return (await repository.findOneOrFail({
      where: { id: existing.id, tenantId },
    })) as Suppression;
  }

  /**
   * Records that a person asked not to be contacted.
   *
   * Immediate, permanent, and it overrides whatever was there — the opposite of
   * a refusal in every respect, because it is a decision rather than a fact
   * about a network.
   */
  async unsubscribe(
    tenantId: string,
    channel: Channel,
    address: string,
    detail?: string,
    manager?: EntityManager,
  ): Promise<Suppression> {
    const repository = this.manager(manager).getRepository(Suppression);
    const existing = await repository.findOne({
      where: { tenantId, channel, address: this.kept(address) },
    });

    if (existing) {
      await repository.update(
        { id: existing.id, tenantId },
        {
          reason: 'unsubscribed',
          detail: this.told(detail ?? null) ?? existing.detail,
          expiresAt: null,
        },
      );

      return repository.findOneOrFail({ where: { id: existing.id, tenantId } });
    }

    return repository.save(
      repository.create({
        tenantId,
        channel,
        address: this.kept(address),
        reason: 'unsubscribed',
        detail: this.told(detail ?? null),
        failures: 0,
        expiresAt: null,
      }),
    );
  }

  /** Lets an address be written to again, at the business's request. */
  async allowAgain(
    tenantId: string,
    channel: Channel,
    address: string,
    manager?: EntityManager,
  ): Promise<void> {
    await this.manager(manager)
      .getRepository(Suppression)
      .delete({ tenantId, channel, address: this.kept(address) });
  }
}
