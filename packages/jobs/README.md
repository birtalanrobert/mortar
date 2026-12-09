# @birtalanrobert/jobs

Background jobs on BullMQ: typed definitions, workers, scheduled tasks and a
forward-window scanner.

## Using it in a NestJS application

```ts
import { JobsModule } from '@birtalanrobert/jobs';

@Module({
  imports: [
    ConfigModule.forRoot({ schema: envSchema }),
    LoggerModule.forRootAsync({/* … */}),
    DatabaseModule.forRootAsync({/* … */}),
    RedisModule.forRootAsync({/* … */}),

    JobsModule.forRootAsync({
      inject: [ConfigModule.token(), AuditService],
      useFactory: (config: AppConfig, audit: AuditService) => ({
        redis: { url: config.REDIS_URL },
        prefix: config.QUEUE_PREFIX,
        concurrency: config.QUEUE_CONCURRENCY,
        /**
         * What happens when a job has exhausted every attempt. BullMQ keeps
         * the failed job, but keeping it is not the same as anybody knowing.
         */
        onDeadLetter: async (job, error) => {
          await audit.record({
            action: 'job.dead_lettered',
            entityType: 'job',
            entityId: String(job.id),
            metadata: { queue: job.queueName, error: error.message },
          });
        },
      }),
    }),
  ],
})
export class AppModule {}
```

`@Global()`. Register it after Redis, which it connects through.

## Defining a job

A definition is the shared vocabulary between whoever enqueues and whoever
runs — the queue, the name, the retry policy and the payload type in one place.
**Both sides import the same definition**; a copied contract eventually becomes
a different contract.

```ts
import { defineJob } from '@birtalanrobert/jobs';

export const sendReminder = defineJob<{ reminderId: string; tenantId: string }>({
  name: 'reminder.send',
  queue: 'notifications',
  // A stable id makes enqueuing idempotent: BullMQ ignores a second job with
  // an id it already holds. No colons — BullMQ reserves them as key separators.
  idFor: (payload) => `reminder-${payload.reminderId}`,
  options: {
    attempts: 5,
    // Exponential, not fixed: the usual reason a notification fails is that a
    // provider is briefly unwell, and a fixed interval is indistinguishable
    // from hammering it.
    backoff: { type: 'exponential', delay: 5_000 },
  },
});
```

## Enqueuing

```ts
constructor(private readonly queues: JobQueues) {}

await this.queues.enqueue(sendReminder, { reminderId, tenantId });
```

`schedule(definition, payload, runAt)` enqueues for a later moment. The delay
is worked out on the process's clock and then **waited in real time by Redis**:
a clock moved forward after the job was scheduled does not bring it forward.
Work that must follow the product's clock — a reminder, an expiry, a day's
close — is found by the scanner below, which follows it.

## Handling

```ts
@Injectable()
export class RemindersHandlers implements OnApplicationBootstrap {
  constructor(private readonly workers: JobWorkers) {}

  onApplicationBootstrap() {
    this.workers.register(sendReminder, async (payload) => {
      /* … */
    });
  }
}
```

The runner records `job_duration_ms`, `jobs_total` labelled by outcome, and
`jobs_dead_lettered_total` — in the runner rather than in each handler, because
those are properties of the runner and identical in every service.

## Scheduled tasks

```ts
this.scheduler.register({
  name: 'reminders.purge',
  intervalMs: 60 * 60 * 1000,
  run: async () => this.queues.enqueue(purgeReminders, { olderThan }),
  // On start, it runs only if this hour has not run anywhere in the fleet yet;
  // without it, the first run is at the next hour.
  runOnStart: false,
});
```

`TaskScheduler` runs a task **once per interval across the fleet**. Intervals
are counted from the epoch, so every replica ticks at the start of each one —
12:00, 13:00, 14:00 for an hour — and the first to tick claims it. The claim is
never released, only left to expire, so a replica that reaches the same interval
later finds it taken; and a run still going when the next interval starts is not
joined by a second. Keep the callback short — it enqueues rather than doing the
work.

**A clock that moves is followed at once.** The timer for the next interval
runs in real time, so a test or a local clock moved forward a day would leave
the day's tasks waiting a real day. The scheduler listens for the clock's
announcement (`onTimeMoved` in `@birtalanrobert/clock`; a fixed clock announces
its own moves, and a product moving an offset clock calls `announceTimeMoved`):
a task whose next interval has begun runs at once, and every other is armed
again from the new time. It runs **once, for the interval the clock landed
in**, not once for each interval it jumped over — a sweep run for now covers
what the skipped ones would have done. Work that must happen for every moment
the clock passed is the scanner's.

`stop()` answers once the runs under way have finished, and `JobsModule` awaits
it before the application's connections close, so a shutdown never closes the
database under a run. A task whose run could outlast a shutdown's patience
watches for its own stop and ends early.

## The scanner

For work that comes due rather than work that is requested. A **forward
window** — "what falls due in the next few minutes" — scanned periodically,
instead of one scheduled job per item.

The difference matters at scale: a million reminders is a million timers under
the second design, and one query under this one. It also survives a deadline
moving, which a scheduled timer does not.

**A clock that jumps forward does not skip work.** The scanner remembers where
its last window ended; when the clock has moved past it — a test or local clock
moved on, or a process that slept through several intervals — the next window
starts there, so everything due in between fires once, late rather than never.
A running scanner also scans as soon as the clock announces a move, rather than
an interval later.
Its duplicate claims are kept by Redis in real time, and the
`scanner_last_success_timestamp_ms` gauge is real time too, because monitoring
compares it with its own clock. Everything else reads `now()` from
`@birtalanrobert/clock`.

## When Redis is down

The queue's connection says the outage once, as the application's client does
(`@birtalanrobert/redis`'s `watchConnection`, with `LoggerModule` registered).
Its workers and queues pass on every failed reconnection as an error of their
own, several a second each; while the connection is down those are said at
`debug`, and any other at `error` as before. A worker closing then does not
wait for its jobs in flight — none could record its end without Redis, and each
is taken up again as stalled — because BullMQ's graceful close would wait for
Redis to come back.

## Queues are concurrency pools

Give housekeeping its own queue. Maintenance must never sit behind a backlog of
notifications, and notifications must never wait behind a slow sweep.
