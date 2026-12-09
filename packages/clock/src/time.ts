/**
 * Where "now" comes from.
 *
 * **One source, for every package in the process.** A session expiring, a token
 * lapsing, a scanner finding work due, the `created_at` written into a row:
 * each of these asks what time it is, and a product that tests them, or that
 * moves its clock forward to see what a week of use looks like, needs every one
 * of them to get the same answer. Before this, about a hundred and twenty places
 * read the machine's clock directly and the database filled in the rest, so
 * "the time" was whatever each line of code happened to ask.
 *
 * The source is installed once, at boot — `TimeModule` does it in a NestJS
 * application, a test calls `useTimeSource` — and kept on `globalThis` under a
 * registered symbol rather than in this module's scope. Two copies of this
 * package in one dependency tree are ordinary (a consumer pins one version, a
 * package depends on another), and a source installed in one copy that the
 * other could not see would be exactly the disagreement this exists to end.
 *
 * Two kinds of reading are deliberately **not** the current time, and have
 * their own functions so that a search for a stray `Date.now()` finds only
 * mistakes:
 *
 * - **How long something took**, or a deadline for waiting on something: use
 *   `monotonicMs`. A fixed test clock would otherwise make every wait endless,
 *   and an offset clock jumping forward would cut one short.
 * - **Expiries kept by Redis itself** — a scanner's duplicate claims, a rate
 *   limit's window, the replay window of a repeated request: use `realNowMs`.
 *   Redis counts its own TTLs in real time, so the value compared against them
 *   has to be real time too. A product never depends on those across a jump of
 *   its own clock.
 */

/** Anything that can say what time it is. */
export interface TimeSource {
  /** The current instant. */
  now(): Date;
}

/** A source whose time a test sets, and moves on itself. */
export interface FixedTime extends TimeSource {
  /** Moves to this instant. */
  set(at: Date | number | string): void;
  /** Moves forward (or back, if negative) by this many milliseconds. */
  advance(ms: number): void;
}

export interface OffsetTimeOptions {
  /**
   * How far ahead of the base clock it is, in milliseconds, read on every
   * call — so that whatever the product controls the offset with can change it
   * while the process runs. It must answer synchronously; a product that keeps
   * the offset somewhere slow refreshes a cached copy on its own schedule.
   *
   * **Whatever changes it calls `announceTimeMoved()` afterwards.** Only the
   * product knows when its offset changed, and work armed for a moment on the
   * old time — a scheduled task's next interval — waits in real time until it
   * is told.
   */
  readonly offsetMs: () => number;
  /**
   * Whether this deployment is marked production. An offset clock refuses to
   * exist there: a clock someone can move is a test instrument, and in
   * production it would be a way to expire every session, release every hold
   * and send every reminder at once.
   */
  readonly production: boolean;
  /** The clock the offset is added to. The machine's, unless a test says otherwise. */
  readonly base?: TimeSource;
}

/** Raised when an offset clock is asked for in a deployment marked production. */
export class OffsetTimeInProductionError extends Error {
  constructor() {
    super(
      'An offset clock cannot be used in a deployment marked production. ' +
        'Use the system clock there; the offset exists for local work and tests.',
    );
    this.name = 'OffsetTimeInProductionError';
  }
}

/** The machine's clock. The default source, and the only one in production. */
export const systemTime: TimeSource = Object.freeze({
  now: (): Date => new Date(),
});

const SLOT = Symbol.for('@birtalanrobert/clock/time-source');
const MOVED = Symbol.for('@birtalanrobert/clock/time-moved');

/** Told that the time moved other than by passing: see `onTimeMoved`. */
export type TimeMovedListener = () => void;

interface Slot {
  [SLOT]?: TimeSource;
  [MOVED]?: Set<TimeMovedListener>;
}

/**
 * Installs the source every package in this process reads from.
 *
 * Called once at boot, or by a test before it runs. Installing `systemTime`
 * puts things back. Announces that the time moved, since the new source may
 * answer anything.
 */
export function useTimeSource(source: TimeSource): void {
  (globalThis as Slot)[SLOT] = source;
  announceTimeMoved();
}

function movedListeners(): Set<TimeMovedListener> {
  const slot = globalThis as Slot;
  slot[MOVED] ??= new Set();
  return slot[MOVED];
}

/**
 * Calls `listener` whenever the time moves other than by passing: a test sets
 * or advances its clock, another source is installed, or a product moves its
 * offset clock. Answers a function that stops the calls.
 *
 * **Why it exists.** Work that waits for a moment — a scheduled task armed for
 * the next interval's start — waits with a timer, and timers run in real time.
 * Move the clock forward a day and that timer still has its real hours to go:
 * the day's tasks would run a real day later, which is no use to a test or to
 * a person advancing a local clock to watch a day's work happen. A listener
 * re-arms such work at once. Work that polls (a window scanner) catches up
 * anyway and listens only to do it sooner.
 *
 * Kept on `globalThis` beside the source, so a listener registered through one
 * copy of this package hears a move announced through another.
 */
export function onTimeMoved(listener: TimeMovedListener): () => void {
  movedListeners().add(listener);
  return () => {
    movedListeners().delete(listener);
  };
}

/**
 * Tells every listener that the time moved. `useTimeSource` and `fixedTime`
 * call it themselves; a product moving an offset clock calls it after changing
 * the offset.
 *
 * Every listener is called even if one throws; then the failure is thrown, so
 * that whoever moved the time hears it.
 */
export function announceTimeMoved(): void {
  const failures: unknown[] = [];
  for (const listener of [...movedListeners()]) {
    try {
      listener();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, `${failures.length} listeners failed when the time moved`);
  }
}

/** The source currently installed: `systemTime` until something else is. */
export function currentTimeSource(): TimeSource {
  return (globalThis as Slot)[SLOT] ?? systemTime;
}

/** The current instant, from the installed source. */
export function now(): Date {
  return currentTimeSource().now();
}

/** The current instant in milliseconds since the epoch, from the installed source. */
export function nowMs(): number {
  return now().getTime();
}

/** The current instant in whole seconds since the epoch, from the installed source. */
export function nowSeconds(): number {
  return Math.floor(nowMs() / 1000);
}

/**
 * Real time, never fixed and never offset.
 *
 * Only for values compared with expiries Redis keeps itself. Anything a product
 * decides — whether a session has expired, whether a reminder is due — uses
 * `now`, which a test can fix.
 */
export function realNowMs(): number {
  return Date.now();
}

/**
 * A monotonic reading in milliseconds, for measuring how long something took
 * or how long to keep waiting. Not a time of day: only differences between two
 * readings mean anything.
 */
export function monotonicMs(): number {
  return performance.now();
}

/**
 * A clock that stands still until it is told to move. For tests. Each move is
 * announced (`onTimeMoved`), so work armed on the old time follows it.
 */
export function fixedTime(at: Date | number | string): FixedTime {
  let current = instantOf(at);

  return {
    now: () => new Date(current),
    set: (next) => {
      current = instantOf(next);
      announceTimeMoved();
    },
    advance: (ms) => {
      current += ms;
      announceTimeMoved();
    },
  };
}

/**
 * The base clock plus an offset the product controls.
 *
 * This is how a local environment moves time forward — to see a session
 * expire, a reservation's reminder fire, a month of reports fill in — without
 * touching the machine's clock. It refuses to be created in a deployment marked
 * production.
 */
export function offsetTime(options: OffsetTimeOptions): TimeSource {
  if (options.production) throw new OffsetTimeInProductionError();

  const base = options.base ?? systemTime;
  return { now: () => new Date(base.now().getTime() + options.offsetMs()) };
}

function instantOf(at: Date | number | string): number {
  const value = at instanceof Date ? at.getTime() : typeof at === 'number' ? at : Date.parse(at);
  if (!Number.isFinite(value)) throw new Error(`Not an instant: ${String(at)}`);
  return value;
}
