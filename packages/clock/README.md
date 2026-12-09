# @birtalanrobert/clock

Wall-clock and interval arithmetic across time zones. No dependencies, no
framework, no database.

```bash
pnpm add @birtalanrobert/clock
```

## Why it exists

Two sentences, forgotten, account for most scheduling bugs:

**A date is not an instant.** "Tuesday the fourteenth" at a salon in Bucharest
and one in Budapest are different spans of real time, and anything that
conflates them is wrong for one of them. So a `LocalDate` is a `YYYY-MM-DD`
string in some location's own reckoning, never a `Date`.

**A duration is not a difference of wall clocks.** A 22:00–06:00 shift is eight
hours on almost every night of the year, **seven** on the spring-forward night
and **nine** on the autumn one. The elapsed time between two instants is the
honest answer; it is the _boundaries_ that need the zone.

```ts
import { toInstant, localMinuteOfDay, durationMinutes } from '@birtalanrobert/clock';

// 02:30 does not exist on the spring-forward night. Say so, rather than
// silently landing an hour away.
const { instant, resolution } = toInstant('Europe/Bucharest', '2027-03-28', 150);
resolution; // 'gap'
```

## What it gives you

|                                                     |                                                                                                                                       |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `offsetMinutesAt`                                   | The offset a zone is on at an instant, read from `Intl` rather than a table — so the tz database is the runtime's and updates with it |
| `toInstant`                                         | A local wall clock to an instant, reporting `gap` and `ambiguous` rather than hiding them                                             |
| `localDateOf` · `localMinuteOfDay`                  | The reverse, in a location's own reckoning                                                                                            |
| `transitionMinutesOn`                               | How many minutes a local date actually had — 1380 or 1500, twice a year                                                               |
| `overlaps` · `intersect` · `subtract` · `normalise` | Interval arithmetic on instants                                                                                                       |

`MinuteOfDay` **may exceed 1440** on purpose: a bar open until 02:00 closes at
minute 1560 of the day it opened, not at minute 120 of the next one. That is
what makes an overnight span one interval rather than two rows something has to
remember to stitch together.

## The current time

Every package reads the time through `now()`, and one installed source decides
what it answers. A session expiring, a token lapsing, a scanner finding work
due and the `created_at` written into a row all get the same answer, so a test
can fix the time and a local environment can move it forward without touching
the machine's clock.

```ts
import { fixedTime, now, offsetTime, useTimeSource } from '@birtalanrobert/clock';

// In a test: fixed, and moved on by the test itself.
const time = fixedTime('2031-01-01T00:00:00Z');
useTimeSource(time);
time.advance(24 * 60 * 60 * 1000);
now(); // 2031-01-02T00:00:00Z

// Locally: the machine's clock plus an offset the product controls.
useTimeSource(offsetTime({ offsetMs: () => offset, production: false }));
```

In a NestJS application `TimeModule` installs it while the container is built,
and offers it for injection with `@InjectTime()`:

```ts
import { TimeModule } from '@birtalanrobert/clock/nestjs';

TimeModule.forRootAsync({ inject: [CONFIG], useFactory: (config) => sourceFrom(config) });
```

**An offset clock refuses to exist in a deployment marked production.** A clock
someone can move is a test instrument; in production it would be a way to
expire every session and send every reminder at once.

### When the time moves

Work that waits for a moment waits with a timer, and timers run in real time.
Move the clock forward a day and a task armed for the next interval's start
still has its real hours to go. So a move is announced, and whatever waits
listens:

```ts
import { announceTimeMoved, onTimeMoved } from '@birtalanrobert/clock';

const stop = onTimeMoved(() => rearm()); // `jobs` does this for its scheduler and scanner

offset += 24 * 60 * 60 * 1000;
announceTimeMoved(); // whoever moves an offset clock says so
```

`useTimeSource` and a fixed clock's `set` and `advance` announce by
themselves. An offset clock cannot: only the product knows when its offset
changed, so the product calls `announceTimeMoved()` after changing it. Every
listener is called even if one throws, and then the failure is thrown to
whoever moved the time. The listeners live on `globalThis` beside the source.

The source lives on `globalThis` under a registered symbol, so two copies of
this package in one dependency tree read the same one.

Two readings are deliberately **not** the current time, and have functions of
their own so that the search for a stray `Date.now()` — a test in this
repository that fails on one — finds only mistakes:

- **`monotonicMs()`** measures how long something took, and how long to keep
  waiting. Under a fixed clock a wait measured on `now()` would never end.
- **`realNowMs()`** is real time, for values compared with **expiries Redis
  keeps itself**: a scanner's duplicate claims, a rate limit's window, the
  replay window of a repeated request. Redis counts those TTLs in real time, so
  they stay on real time when the product's clock moves. A product never
  depends on them across a jump of its own clock.

## Where it came from

Project 02's slot engine, extracted at its second consumer — project 07's rota —
under the rule that a capability two or more specifications call for belongs
here from the start. Six of the seventeen schedule against somebody's local
wall clock.

What stays in each project is the engine built _on_ this: the slot engine, the
scheduling rules engine, the costing engine. They share this substrate and no
logic.

## Calendar months

`addDays` has siblings: `addMonths`, `daysInMonth`, `startOfMonth`, `endOfMonth`.

`addMonths` **clamps to the target month's last day** rather than rolling over.
31 January plus one month is 28 February — the 29th in a leap year — and not the
3rd of March, which is what `Date.prototype.setMonth` produces. That is the rule
both of this programme's markets expect for a rent payment day, and it is the
rule every subscription and tariff cycle needs too; deciding it once is the
reason it lives here rather than at each call site.

It is not reversible — 31 January forward a month and back again is 28 January —
so anything generating a series must step from a fixed anchor rather than from
its own previous result, or every February permanently shortens the payment day.
