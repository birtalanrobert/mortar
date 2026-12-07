# @birtalanrobert/database

The TypeORM data source, transactions with savepoints, and migrations that are
safe to run from several replicas at once.

## Using it in a NestJS application

```ts
import { DatabaseModule } from '@birtalanrobert/database';
import { entities, migrations } from './database/entities';

@Module({
  imports: [
    ConfigModule.forRoot({ schema: envSchema }),
    LoggerModule.forRootAsync({/* … */}),

    DatabaseModule.forRootAsync({
      inject: [ConfigModule.token()],
      useFactory: (config: AppConfig) => ({
        url: config.DATABASE_URL,
        entities,
        migrations,
        poolSize: config.DATABASE_POOL_SIZE,
        statementTimeoutMs: config.DATABASE_STATEMENT_TIMEOUT,
        ssl: config.DATABASE_SSL,
        applicationName: config.SERVICE_NAME,
        migrationsRun: true,
        assertMigrations: true,
      }),
    }),
  ],
})
export class AppModule {}
```

Register it **after** the logger and **before** anything that queries. The
module is `@Global()`; there is no `forFeature`, because entities are declared
once in the options rather than per feature module.

### `entities` and `migrations`

Assemble both in one file that the application and the migration CLI both
import, so the two cannot disagree:

```ts
export const entities = [...authEntities, ...auditEntities, Tenant, Request];
export const migrations = [...authMigrations, ...auditMigrations, CreateFoundations1787757482317];
```

### `migrationsRun` and `assertMigrations`

`migrationsRun: true` applies pending migrations at boot, guarded by a Postgres
advisory lock inside the package — several replicas starting together are safe:
one applies, the rest wait and then find nothing pending.

`assertMigrations: true` refuses to serve traffic if anything is still pending
afterwards. It only ever fires when a run silently applied nothing, which is
exactly the failure that is otherwise invisible.

If a migration is slow enough that it holds up a rollout, turn `migrationsRun`
off and run it as a release step instead.

## Injecting the data source

```ts
import { InjectDataSource } from '@birtalanrobert/database';
import type { DataSource } from 'typeorm';

@Injectable()
export class Thing {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}
}
```

## Transactions

```ts
import { runInTransaction, resolveManager } from '@birtalanrobert/database';

await runInTransaction(dataSource, async (manager) => {
  await manager.save(thing);
  await other.doWork(manager); // same transaction, passed explicitly
});
```

Nesting uses **savepoints** rather than a second transaction, so an inner
failure rolls back only the inner work and the outer transaction decides what
to do about it.

`resolveManager(dataSource)` returns the ambient transaction's manager if one is
open and the plain manager otherwise — which is how a service method works both
standalone and as part of a larger transaction without two code paths.

`independent: true` forces a separate transaction, for work that must survive
the outer one rolling back — recording that an external call was attempted, for
instance.

`afterCommit(callback)` is where side effects go: an email, an enqueued job, a
cache invalidation. The callback runs once the outermost transaction commits,
and at once when there is no transaction. **A callback registered inside a
savepoint runs only if that savepoint is released too**, so work rolled back to
a savepoint takes its side effects with it. `bindTransactionManager` binds a
transaction that application code commits, out of this package's sight, so
`afterCommit` is refused inside one rather than accepting a callback that would
never run.

`joinCommits(participant, work)` makes `participant` part of every outermost
transaction committed while `work` runs, however deep in it that transaction
is opened: it is called inside each one, with its manager, just before the
commit, so what it writes commits with that transaction's work or not at all,
and it may answer with a callback to run once the commit has happened. Savepoints
are not joined — they commit nothing of their own — and neither is a
transaction bound with `bindTransactionManager`. It is how an idempotency key is
marked done in the transaction that did the work
(`@birtalanrobert/idempotency`).

**In a multi-tenant application use `runInTenantTransaction` from
`@birtalanrobert/tenancy` instead.** It does everything this does and binds the
tenant for row-level security; an unbound read on a protected table returns
nothing at all.

## Testing

`createTestDataSource(entities, { migrations })` builds a data source against
the Docker Postgres, applying the real migrations rather than `synchronize` —
indexes, partial indexes and check constraints are usually the part worth
testing, and `synchronize` skips half of them.

## Row times

`@CreatedAt()` and `@UpdatedAt()` replace TypeORM's `@CreateDateColumn` and
`@UpdateDateColumn`, and `BaseEntity` uses them. TypeORM's left the time to the
database — `DEFAULT now()` on insert, `CURRENT_TIMESTAMP` appended to every
update — so a row was dated by PostgreSQL's clock while everything else was
dated by the process's. These are filled from `now()` in
`@birtalanrobert/clock` by `TimestampSubscriber`, on every insert and update the
ORM makes, query-builder ones included. A creation time the caller sets is kept.

The subscriber is registered by `buildDataSourceOptions`, so every data source
built by this package has it; one built some other way needs
`subscribers: [TimestampSubscriber]`. The columns keep `DEFAULT now()`, so a row
written outside the ORM still gets a time.

## More than one connection

A service may need to act as another database role now and then: a platform
connection that reads across tenants for the few operations that may, a sweep
connection that alone may delete from append-only tables.

```ts
import { DatabaseModule, InjectDataSource } from '@birtalanrobert/database';

DatabaseModule.forRootAsync({ /* the application connection */ });
DatabaseModule.forConnectionAsync('platform', { /* … */ });
DatabaseModule.forConnectionAsync('sweep', { /* … */ });

constructor(@InjectDataSource('platform') private readonly platform: DataSource) {}
```

**Each connection has its own transaction context.** `resolveManager(platform)`
inside the application's transaction returns the platform connection's own
manager, never the application's; `runInTransaction(platform, …)` there opens a
transaction of the platform connection's own, committed or rolled back on its
own. A named connection never runs migrations unless told to.

## Secrets that belong to one tenant

`TenantSecrets` seals a value with a key that belongs to one tenant: a key per
tenant, wrapped by one master key — `files`' `LocalMasterKey`, or a key
management service behind the same three members — and sealed with
`sealSecret`. A value opens only with its tenant's key and only as that tenant's,
so a defect that hands one tenant's credential to another's code path gets an
error rather than a working credential.

```ts
import { TenantSecrets } from '@birtalanrobert/database';

const secrets = new TenantSecrets(masterKey);
const key = await secrets.createKey(tenantId); // store with the tenant
const sealed = await secrets.seal(key, restrictedKey);
const plain = await secrets.open(key, sealed);
```

## Refusing deletion

`deleteGuardSql(table, { exceptRole })` makes a table refuse `DELETE` from
every role but one — the role that runs retention sweeps — including through a
cascade. It is the stronger half of append-only, used by
`appendOnlySql`'s `refuseDelete` in `@birtalanrobert/workflow` and by
`auditDeleteGuardSql` in `@birtalanrobert/audit`. `TRUNCATE` is governed by
privilege instead: grant it to no role that serves requests.

## Base entity and column helpers

`BaseEntity` gives `id`, `createdAt` and `updatedAt`. `JSON_COLUMN` and
`TIMESTAMP_COLUMN` are spread into `@Column({ ... })` so that a `jsonb` column
or a `timestamptz` is declared the same way everywhere.
