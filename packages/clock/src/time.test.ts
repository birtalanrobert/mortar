import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OffsetTimeInProductionError,
  announceTimeMoved,
  currentTimeSource,
  fixedTime,
  monotonicMs,
  now,
  nowMs,
  nowSeconds,
  offsetTime,
  onTimeMoved,
  realNowMs,
  systemTime,
  useTimeSource,
} from './time';

afterEach(() => {
  useTimeSource(systemTime);
});

describe('the installed time source', () => {
  it('is the machine clock until something else is installed', () => {
    expect(currentTimeSource()).toBe(systemTime);

    const before = Date.now();
    const read = nowMs();
    expect(read).toBeGreaterThanOrEqual(before);
    expect(read).toBeLessThanOrEqual(Date.now());
  });

  it('answers every reading from the source a test installed', () => {
    useTimeSource(fixedTime('2031-03-04T05:06:07.890Z'));

    expect(now().toISOString()).toBe('2031-03-04T05:06:07.890Z');
    expect(nowMs()).toBe(Date.parse('2031-03-04T05:06:07.890Z'));
    expect(nowSeconds()).toBe(Math.floor(Date.parse('2031-03-04T05:06:07.890Z') / 1000));
  });

  it('is shared through the global object, so a second copy of this package sees it', () => {
    const fixed = fixedTime('2030-01-01T00:00:00Z');
    useTimeSource(fixed);

    // What another copy of this module would read: the same registered symbol.
    const slot = (globalThis as Record<symbol, unknown>)[
      Symbol.for('@birtalanrobert/clock/time-source')
    ];
    expect(slot).toBe(fixed);
  });

  it('hands out a new Date each time, so a caller cannot move the clock by mutating one', () => {
    useTimeSource(fixedTime('2030-01-01T00:00:00Z'));

    const first = now();
    first.setFullYear(1999);

    expect(now().toISOString()).toBe('2030-01-01T00:00:00.000Z');
  });
});

describe('fixedTime', () => {
  it('stands still until it is moved', () => {
    const time = fixedTime(Date.parse('2030-06-01T12:00:00Z'));

    expect(time.now().toISOString()).toBe('2030-06-01T12:00:00.000Z');
    expect(time.now().toISOString()).toBe('2030-06-01T12:00:00.000Z');

    time.advance(90_000);
    expect(time.now().toISOString()).toBe('2030-06-01T12:01:30.000Z');

    time.set(new Date('2030-06-02T00:00:00Z'));
    expect(time.now().toISOString()).toBe('2030-06-02T00:00:00.000Z');
  });

  it('refuses something that is not an instant', () => {
    expect(() => fixedTime('not a date')).toThrow(/Not an instant/);
  });
});

describe('offsetTime', () => {
  it('adds the offset to the base clock, reading the offset on every call', () => {
    let offset = 0;
    const base = fixedTime('2030-01-01T00:00:00Z');
    const time = offsetTime({ offsetMs: () => offset, production: false, base });

    expect(time.now().toISOString()).toBe('2030-01-01T00:00:00.000Z');

    offset = 24 * 60 * 60 * 1000;
    expect(time.now().toISOString()).toBe('2030-01-02T00:00:00.000Z');

    base.advance(1000);
    expect(time.now().toISOString()).toBe('2030-01-02T00:00:01.000Z');
  });

  it('runs on the machine clock when no base is given', () => {
    const time = offsetTime({ offsetMs: () => 60_000, production: false });

    const read = time.now().getTime() - 60_000;
    expect(Math.abs(read - Date.now())).toBeLessThan(1000);
  });

  it('refuses to exist in a deployment marked production', () => {
    expect(() => offsetTime({ offsetMs: () => 0, production: true })).toThrow(
      OffsetTimeInProductionError,
    );
  });
});

describe('announcing that the time moved', () => {
  const stops: Array<() => void> = [];
  const listen = (listener: () => void) => {
    stops.push(onTimeMoved(listener));
  };

  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
  });

  it('tells a listener when a fixed clock is set or advanced, after it has moved', () => {
    const time = fixedTime('2030-01-01T00:00:00Z');
    useTimeSource(time);
    const heard: string[] = [];
    listen(() => heard.push(now().toISOString()));

    time.advance(24 * 60 * 60 * 1000);
    time.set('2030-03-01T00:00:00Z');

    expect(heard).toEqual(['2030-01-02T00:00:00.000Z', '2030-03-01T00:00:00.000Z']);
  });

  it('tells a listener when another source is installed', () => {
    const heard = vi.fn();
    listen(heard);

    useTimeSource(fixedTime('2030-01-01T00:00:00Z'));

    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('is announced by whoever moves an offset clock, which only the product can know', () => {
    let offset = 0;
    useTimeSource(offsetTime({ offsetMs: () => offset, production: false }));
    const heard = vi.fn();
    listen(heard);

    offset = 60_000;
    expect(heard).not.toHaveBeenCalled();

    announceTimeMoved();
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('stops telling a listener that has stopped listening', () => {
    const heard = vi.fn();
    const stop = onTimeMoved(heard);
    stop();

    announceTimeMoved();

    expect(heard).not.toHaveBeenCalled();
  });

  it('reaches every listener even when one throws, and then throws what it threw', () => {
    const after = vi.fn();
    listen(() => {
      throw new Error('a listener failed');
    });
    listen(after);

    expect(() => announceTimeMoved()).toThrow('a listener failed');
    expect(after).toHaveBeenCalledTimes(1);
  });

  it('throws every failure together when several listeners throw', () => {
    listen(() => {
      throw new Error('first');
    });
    listen(() => {
      throw new Error('second');
    });

    expect(() => announceTimeMoved()).toThrow(AggregateError);
  });

  it('keeps its listeners beside the source, so a second copy of this package reaches them', () => {
    const heard = vi.fn();
    listen(heard);

    const listeners = (globalThis as Record<symbol, Set<() => void> | undefined>)[
      Symbol.for('@birtalanrobert/clock/time-moved')
    ];
    for (const listener of listeners ?? []) listener();

    expect(heard).toHaveBeenCalledTimes(1);
  });
});

describe('the readings that are not the current time', () => {
  it('reads real time for expiries Redis keeps, whatever the installed source says', () => {
    useTimeSource(fixedTime('2001-01-01T00:00:00Z'));

    expect(Math.abs(realNowMs() - Date.now())).toBeLessThan(1000);
  });

  it('measures elapsed time monotonically, whatever the installed source says', async () => {
    useTimeSource(fixedTime('2001-01-01T00:00:00Z'));

    const start = monotonicMs();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(monotonicMs() - start).toBeGreaterThan(0);
  });
});
