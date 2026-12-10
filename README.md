# mortar

Backend plumbing for NestJS services, as thirty small packages.

Multi-tenant SaaS backends need the same things every time: money that does not
drift, a request context that reaches the logger, an audit trail that cannot lie,
tenant isolation that fails closed, background work that survives the world
changing underneath it. Mortar is those things, written once and tested
properly, so they are not rewritten badly on each new service.

**Plumbing only.** There is no domain model here, no opinion about what a
customer or an order is, and nothing that expects your application to be shaped
a particular way.

## Packages

Every package is versioned and installed independently. Take one or take all
thirty.

| Package                                                   | What it does                                                                                                               |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| [`@birtalanrobert/money`](packages/money)                 | Integer minor-unit money, allocation that never loses a cent, net/gross tax, locale parsing and formatting                 |
| [`@birtalanrobert/context`](packages/context)             | `AsyncLocalStorage` request context: request id, correlation id, tenant, actor, locale                                     |
| [`@birtalanrobert/config`](packages/config)               | Environment validation that fails at boot and reports every problem at once, with secret redaction                         |
| [`@birtalanrobert/observability`](packages/observability) | Structured logging bound to the request context, metrics, correlation                                                      |
| [`@birtalanrobert/http`](packages/http)                   | Error taxonomy, RFC 9457 problem details, exception filter, health checks, locale negotiation                              |
| [`@birtalanrobert/database`](packages/database)           | TypeORM `DataSource` conventions and a **transactional context** every other package writes through                        |
| [`@birtalanrobert/redis`](packages/redis)                 | Connections, distributed locks, tagged cache, sliding-window rate limiting                                                 |
| [`@birtalanrobert/tenancy`](packages/tenancy)             | Tenant resolution, scoped repositories, PostgreSQL row-level security                                                      |
| [`@birtalanrobert/auth`](packages/auth)                   | Identity, scrypt passwords, opaque sessions, single-use tokens, roles and permissions                                      |
| [`@birtalanrobert/audit`](packages/audit)                 | Append-only audit log, enforced by a database trigger                                                                      |
| [`@birtalanrobert/idempotency`](packages/idempotency)     | Idempotency keys for mutating endpoints                                                                                    |
| [`@birtalanrobert/jobs`](packages/jobs)                   | BullMQ conventions, context propagation, and a forward-window scanner                                                      |
| [`@birtalanrobert/billing`](packages/billing)             | Our own revenue: plans, subscriptions, seat and usage metering, invoicing and the plan-feature gate                        |
| [`@birtalanrobert/calendars`](packages/calendars)         | Two-way calendar sync: our appointments pushed out, their busy time pulled in                                              |
| [`@birtalanrobert/clock`](packages/clock)                 | The current time from one source, and wall-clock and interval arithmetic across time zones                                 |
| [`@birtalanrobert/commerce`](packages/commerce)           | Taking money on a business's behalf: payout onboarding, payments, refunds and the record of both                           |
| [`@birtalanrobert/comms`](packages/comms)                 | Outbound email and SMS behind provider ports, inbound email parsing                                                        |
| [`@birtalanrobert/csv`](packages/csv)                     | Reading and writing the tabular files a spreadsheet actually produces, and mapping their columns onto fields               |
| [`@birtalanrobert/files`](packages/files)                 | Pre-signed uploads, per-tenant key scoping, the image pipeline, virus scanning and retention                               |
| [`@birtalanrobert/game-economy`](packages/game-economy)   | A game's premium currency as an append-only ledger: every purchase, grant, spend and refund, reconcilable to the last unit |
| [`@birtalanrobert/links`](packages/links)                 | Signed, expiring links: how somebody reaches a page without an account                                                     |
| [`@birtalanrobert/messaging`](packages/messaging)         | SMS segment counting, quiet hours, pumping detection and a message credit ledger                                           |
| [`@birtalanrobert/phone`](packages/phone)                 | Telephone numbers as a durable customer identity: matching, formatting and dialling                                        |
| [`@birtalanrobert/printing`](packages/printing)           | ESC/POS rendering, a network transport, a retrying job queue and a virtual printer                                         |
| [`@birtalanrobert/quantity`](packages/quantity)           | A decimal quantity with a unit, and an explicit factor table                                                               |
| [`@birtalanrobert/rates`](packages/rates)                 | Published exchange rates, from the central banks that publish them                                                         |
| [`@birtalanrobert/realtime`](packages/realtime)           | Channels with sequence numbers, gap detection, resume and a tested polling fallback                                        |
| [`@birtalanrobert/vouchers`](packages/vouchers)           | Stored value: gift vouchers, prepaid packages and balances, as an append-only ledger                                       |
| [`@birtalanrobert/wallet`](packages/wallet)               | Apple Wallet and Google Wallet passes: content model, signing, conformance checking and the update web service             |
| [`@birtalanrobert/workflow`](packages/workflow)           | Lifecycle state machines, due dates and signed public links                                                                |

```bash
npm install @birtalanrobert/money @birtalanrobert/http
```

Each package's README explains **why** it is built the way it is; the API is
discoverable from the types.

## The idea worth understanding first

`@birtalanrobert/database` carries the active TypeORM `EntityManager` in the
request context. Every other package resolves through it, so an audit record, an
idempotency key or a row-level-security binding **joins the transaction the
caller already has open**.

```ts
await runInTransaction(dataSource, async () => {
  await orders.save(order);
  await audit.record({ action: 'order.cancelled', before, after });
});
// Both commit, or neither does.
```

Without that, a package holding its own connection pool would write an audit row
for a change that then rolled back — a confident record of something that never
happened. It is the reason the packages compose rather than merely coexist.

## Some things that are deliberate

- **Money is never a float.** Not at any point, in any package.
- **Tenant scoping fails closed.** An unscoped query throws rather than quietly
  returning every tenant's rows, and row-level security is the second line
  behind it. `assertRlsEffective()` exists because RLS is silently inert when
  the connecting role is a superuser.
- **The audit log is append-only in the database**, not merely by convention. A
  trail that can be edited is worth less than one that cannot.
- **Sessions are opaque, not JWTs**, because revoking access immediately matters
  more than avoiding a lookup.
- **Background work scans a forward window** rather than scheduling one job per
  item. A per-item job still fires for something cancelled or rescheduled after
  it was scheduled; a scan reads current state and simply does not find it.
- **Every package has a framework-free core** and, where useful, a thin NestJS
  layer over it. The service is a wrapper, never a reimplementation, so the same
  logic runs in workers, CLI tools and tests.

## Development

Requires Node 20+, pnpm and Docker.

```bash
pnpm install
pnpm db:up              # PostgreSQL and Redis, for integration tests
pnpm test               # unit only — fast, runs anywhere
pnpm test:integration   # needs the Docker stack
pnpm typecheck && pnpm lint && pnpm build
```

Integration tests run against a real PostgreSQL and a real Redis, never mocks,
and they execute the real migrations rather than `synchronize` — which silently
skips triggers, constraints and grants.

Anything with a NestJS module is tested by building a real container, not by
inspecting the `DynamicModule` object it returns. Asserting on `providers`
proves a provider was declared; only `moduleRef.get()` proves it can actually
be resolved, which is a different question and the one that matters.

### Releasing

Each package has its own version, and a release publishes only what the
registry does not already have.

```bash
pnpm version:bump minor http auth   # or: pnpm version:set 1.2.0 http
pnpm install                        # refresh the lockfile
pnpm release --dry-run              # shows exactly what would go out
pnpm release
```

Internal dependencies are declared `workspace:^` and published as
`^<current version>`. A caret range accepts later minors, which is what allows
one package to be released without republishing the others. An exact pin would
not, and would make npm install several copies of the same package as soon as
two versions coexist in a tree — which, for packages whose injection tokens are
symbols, breaks dependency injection rather than merely wasting space.

If a publish fails partway, packages that depend on the failure are held back
and everything unrelated still goes out. Re-running skips whatever succeeded.

## Licence

**AGPL-3.0-only.** Read it, learn from it, use it. If you build a hosted service
on it, that service's source must be released under the AGPL too.

The AGPL is a grant from the copyright holder to everyone else; the copyright
holder is not a licensee of their own work. See [`NOTICE`](NOTICE).

Commercial licences are available for anyone who cannot comply with the AGPL.

**Contributions are not accepted.** A contributor keeps copyright in their
contribution unless they assign it, and a project no longer wholly owned by one
copyright holder cannot be relicensed by that holder. Should that change, a CLA
would be a prerequisite rather than a formality.
