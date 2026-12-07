import { afterEach, describe, expect, it } from 'vitest';
import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import { isStopRequest, suppressionExpiry, REFUSAL_HOLDS_FOR_DAYS } from './suppression';

describe('when a suppression stops applying', () => {
  it('lets a refusal expire, because people change telephones', () => {
    const now = new Date('2026-03-02T10:00:00Z');
    const expires = suppressionExpiry('refused', now);

    expect(expires).not.toBeNull();
    expect(Math.round((expires!.getTime() - now.getTime()) / 86_400_000)).toBe(
      REFUSAL_HOLDS_FOR_DAYS,
    );
  });

  it('never expires an unsubscribe', () => {
    /*
     * The distinction the whole table exists for. A refusal is a fact about a
     * network and can stop being true; "stop writing to me" was a decision, and
     * quietly resuming after ninety days is the complaint that follows.
     */
    expect(suppressionExpiry('unsubscribed')).toBeNull();
  });

  describe('by the installed clock', () => {
    afterEach(() => useTimeSource(systemTime));

    it('counts the hold from the installed time, not the machine’s', () => {
      /*
       * `CommsService.recordRefusal` asks for the expiry without saying when it
       * is, so a product that fixes or moves its clock has to see the hold start
       * at its own "now" — otherwise a refusal recorded in a test set in 2031
       * would have lapsed before it was written.
       */
      const at = new Date('2031-06-02T10:00:00Z');
      useTimeSource(fixedTime(at));

      expect(suppressionExpiry('refused')).toEqual(suppressionExpiry('refused', at));
    });
  });
});

describe('reading a reply as "stop"', () => {
  it('recognises what a carrier expects to work', () => {
    for (const word of ['STOP', 'stop', 'Stop.', ' UNSUBSCRIBE ', 'CANCEL', 'quit']) {
      expect(isStopRequest(word), word).toBe(true);
    }
  });

  it('recognises it in the languages this is sold in', () => {
    for (const word of ['oprire', 'Oprește', 'dezabonare', 'leiratkozás', 'ÁLLJ']) {
      expect(isStopRequest(word), word).toBe(true);
    }
  });

  it('does not take a sentence containing the word for a request', () => {
    /*
     * Matching a substring would unsubscribe somebody for confirming an
     * appointment. "Stop by at four" is a customer talking to their salon.
     */
    expect(isStopRequest('stop by at four')).toBe(false);
    expect(isStopRequest('can I cancel my appointment?')).toBe(false);
    expect(isStopRequest('Nem tudok jönni')).toBe(false);
  });
});
