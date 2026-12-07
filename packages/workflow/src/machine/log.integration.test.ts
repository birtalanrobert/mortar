import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import { createTestDataSource } from '@birtalanrobert/database';
import { Entity, Index, type DataSource } from 'typeorm';
import { defineMachine } from './machine';
import { TransitionLog, TransitionRefused } from './log';
import { TransitionLogEntity, appendOnlySql } from './log.entity';

type State = 'received' | 'diagnosed' | 'repaired' | 'collected' | 'returned';
type Trigger = 'diagnose' | 'repair' | 'collect' | 'give_back';
type Actor = 'staff' | 'customer' | 'system';

/**
 * A product's own table, which is the point of the base class.
 *
 * Declared here rather than reusing one from a package, because what is being
 * tested is that a product can bring its own table name and index and have the
 * service work against it.
 */
@Entity('test_ticket_transitions')
@Index('ix_test_ticket_transitions_subject', ['subjectId', 'occurredAt'])
class TicketTransition extends TransitionLogEntity {}

const MACHINE = defineMachine<State, Trigger, Actor>({
  states: ['received', 'diagnosed', 'repaired', 'collected', 'returned'],
  initial: 'received',
  terminal: ['collected', 'returned'],
  transitions: [
    { from: 'received', to: 'diagnosed', trigger: 'diagnose', by: ['staff'] },
    { from: 'diagnosed', to: 'repaired', trigger: 'repair', by: ['staff'] },
    { from: 'diagnosed', to: 'returned', trigger: 'give_back', by: ['staff'] },
    { from: 'repaired', to: 'collected', trigger: 'collect', by: ['staff', 'customer'] },
  ],
});

const TENANT = '11111111-1111-4111-8111-111111111111';
const TICKET = '22222222-2222-4222-8222-222222222222';

let dataSource: DataSource;
let log: TransitionLog<State, Trigger, Actor>;

beforeEach(async () => {
  dataSource ??= await createTestDataSource([TicketTransition], {
    migrations: [
      class CreateTestTicketTransitions1788000000000 {
        name = 'CreateTestTicketTransitions1788000000000';
        async up(runner: { query: (sql: string) => Promise<unknown> }) {
          await runner.query(`
            CREATE TABLE "test_ticket_transitions" (
              "id" uuid NOT NULL DEFAULT gen_random_uuid(),
              "tenant_id" uuid NOT NULL,
              "subject_id" uuid NOT NULL,
              "from_state" varchar(48),
              "to_state" varchar(48) NOT NULL,
              "trigger" varchar(48) NOT NULL,
              "actor" varchar(160) NOT NULL,
              "actor_type" varchar(32) NOT NULL,
              "reason" text,
              "reverses" uuid,
              "detail" jsonb,
              "occurred_at" timestamptz NOT NULL DEFAULT now(),
              CONSTRAINT "pk_test_ticket_transitions" PRIMARY KEY ("id")
            )
          `);
          // The real trigger, from the package. `synchronize` would create the
          // columns and silently skip this.
          for (const statement of appendOnlySql('test_ticket_transitions')) {
            await runner.query(statement);
          }
        }
        async down() {}
      },
    ],
  });

  await dataSource.query(`DELETE FROM "test_ticket_transitions"`);
  log = new TransitionLog<State, Trigger, Actor>(MACHINE, TicketTransition);
});

afterAll(async () => {
  if (dataSource?.isInitialized) await dataSource.destroy();
});

const open = () =>
  log.record(dataSource.manager, {
    subjectId: TICKET,
    tenantId: TENANT,
    from: null,
    trigger: 'diagnose',
    actor: 'ana',
    actorType: 'staff',
  });

describe('the transition log', () => {
  it('opens on the lifecycle’s initial state, whatever it is asked for', async () => {
    // A subject created directly into the middle of its lifecycle has skipped
    // everything that should have happened first, and no later query can tell.
    const opened = await open();

    expect(opened.from).toBeNull();
    expect(opened.to).toBe('received');
  });

  it('records a legal move and answers with where it lands', async () => {
    await open();
    const moved = await log.record(dataSource.manager, {
      subjectId: TICKET,
      tenantId: TENANT,
      from: 'received',
      trigger: 'diagnose',
      actor: 'ana',
      actorType: 'staff',
      detail: { fault: 'screen' },
    });

    expect(moved).toMatchObject({ from: 'received', to: 'diagnosed' });
  });

  it('refuses a move the actor may not make, and says what they may', async () => {
    await open();

    await expect(
      log.record(dataSource.manager, {
        subjectId: TICKET,
        tenantId: TENANT,
        from: 'received',
        trigger: 'diagnose',
        actor: 'the customer',
        actorType: 'customer',
      }),
    ).rejects.toThrow(TransitionRefused);
  });

  it('writes nothing when it refuses', async () => {
    // The check and the write are the same call precisely so that this holds.
    // A refusal that still left a row would make the log evidence of a move
    // that never happened.
    await open();
    await expect(
      log.record(dataSource.manager, {
        subjectId: TICKET,
        tenantId: TENANT,
        from: 'received',
        trigger: 'collect',
        actor: 'ana',
        actorType: 'staff',
      }),
    ).rejects.toThrow();

    expect(await log.history(dataSource.manager, TICKET, TENANT)).toHaveLength(1);
  });

  it('rolls back with the caller, because it never opens its own transaction', async () => {
    /*
     * The reason every method takes an `EntityManager`.
     *
     * A subject whose state advanced without a log entry has a hole in its
     * history; a log entry for a move that rolled back is worse, because it
     * vouches for something that did not happen.
     */
    await open();

    await expect(
      dataSource.transaction(async (manager) => {
        await log.record(manager, {
          subjectId: TICKET,
          tenantId: TENANT,
          from: 'received',
          trigger: 'diagnose',
          actor: 'ana',
          actorType: 'staff',
        });
        throw new Error('the caller failed after the move');
      }),
    ).rejects.toThrow('the caller failed after the move');

    expect(await log.history(dataSource.manager, TICKET, TENANT)).toHaveLength(1);
  });

  it('cannot be rewritten', async () => {
    const opened = await open();

    await expect(
      dataSource.query(
        `UPDATE "test_ticket_transitions" SET "actor" = 'somebody else' WHERE id = $1`,
        [opened.id],
      ),
    ).rejects.toThrow(/append-only/);

    /*
     * A delete is allowed, and that is deliberate.
     *
     * This table carries a foreign key to its subject with `ON DELETE CASCADE`
     * in every real product, so blocking deletes would mean a customer's right
     * to erasure could not be honoured without dropping the trigger first —
     * done under pressure, on production, and sometimes not put back.
     *
     * What must not happen is history being *rewritten*, which is the assertion
     * above. Removing a subject and everything about it leaves no misleading
     * record behind; a silently edited actor does.
     */
    await expect(
      dataSource.query(`DELETE FROM "test_ticket_transitions" WHERE id = $1`, [opened.id]),
    ).resolves.toBeDefined();
  });

  it('reads a history oldest first', async () => {
    await open();
    await log.record(dataSource.manager, {
      subjectId: TICKET,
      tenantId: TENANT,
      from: 'received',
      trigger: 'diagnose',
      actor: 'ana',
      actorType: 'staff',
    });
    await log.record(dataSource.manager, {
      subjectId: TICKET,
      tenantId: TENANT,
      from: 'diagnosed',
      trigger: 'repair',
      actor: 'ana',
      actorType: 'staff',
    });

    expect(
      (await log.history(dataSource.manager, TICKET, TENANT)).map((row) => row.toState),
    ).toEqual(['received', 'diagnosed', 'repaired']);
  });

  it('shows one subject nothing of another’s', async () => {
    await open();
    const other = '33333333-3333-4333-8333-333333333333';

    expect(await log.history(dataSource.manager, other, TENANT)).toEqual([]);
  });

  it('refuses a move with no actor', async () => {
    await expect(
      log.record(dataSource.manager, {
        subjectId: TICKET,
        tenantId: TENANT,
        from: null,
        trigger: 'diagnose',
        actor: '   ',
        actorType: 'staff',
      }),
    ).rejects.toThrow(/needs an actor/);
  });
});

describe('reversing a move', () => {
  const reach = async (...moves: Array<[State, Trigger]>) => {
    await open();
    for (const [from, trigger] of moves) {
      await log.record(dataSource.manager, {
        subjectId: TICKET,
        tenantId: TENANT,
        from,
        trigger,
        actor: 'ana',
        actorType: 'staff',
      });
    }
  };

  it('is the only way out of a terminal state', async () => {
    await reach(['received', 'diagnose'], ['diagnosed', 'repair'], ['repaired', 'collect']);

    // Nothing may transition out of `collected` — the machine refuses to be
    // defined that way. A device handed to the wrong person still has to be
    // put right, and this is how.
    expect(MACHINE.available('collected', 'staff')).toEqual([]);

    const reversed = await log.reverse(dataSource.manager, {
      subjectId: TICKET,
      tenantId: TENANT,
      actor: 'the owner',
      actorType: 'staff',
      reason: 'handed to the wrong customer',
    });

    expect(reversed).toMatchObject({ from: 'collected', to: 'repaired' });
  });

  it('records the reversal rather than deleting the mistake', async () => {
    await reach(['received', 'diagnose']);
    await log.reverse(dataSource.manager, {
      subjectId: TICKET,
      tenantId: TENANT,
      actor: 'the owner',
      actorType: 'staff',
      reason: 'diagnosed the wrong device',
    });

    const history = await log.history(dataSource.manager, TICKET, TENANT);

    // Three rows: the mistake is still there. A log that can be tidied is not
    // evidence of anything.
    expect(history).toHaveLength(3);
    expect(history[2]).toMatchObject({
      trigger: 'reverse',
      fromState: 'diagnosed',
      toState: 'received',
      reason: 'diagnosed the wrong device',
    });
    expect(history[2]?.reverses).toBe(history[1]?.id);
  });

  it('refuses a reversal with no reason', async () => {
    await reach(['received', 'diagnose']);

    await expect(
      log.reverse(dataSource.manager, {
        subjectId: TICKET,
        tenantId: TENANT,
        actor: 'the owner',
        actorType: 'staff',
        reason: '  ',
      }),
    ).rejects.toThrow(TransitionRefused);
  });

  it('refuses to reverse a reversal', async () => {
    // Oscillation means nothing. Going forward again is an ordinary move and
    // should read as one in the history.
    await reach(['received', 'diagnose']);
    await log.reverse(dataSource.manager, {
      subjectId: TICKET,
      tenantId: TENANT,
      actor: 'the owner',
      actorType: 'staff',
      reason: 'wrong device',
    });

    await expect(
      log.reverse(dataSource.manager, {
        subjectId: TICKET,
        tenantId: TENANT,
        actor: 'the owner',
        actorType: 'staff',
        reason: 'again',
      }),
    ).rejects.toThrow(/itself a reversal/);
  });

  it('refuses to reverse the opening move', async () => {
    await open();

    await expect(
      log.reverse(dataSource.manager, {
        subjectId: TICKET,
        tenantId: TENANT,
        actor: 'the owner',
        actorType: 'staff',
        reason: 'created by mistake',
      }),
    ).rejects.toThrow(/no state to return to/);
  });

  it('refuses to reverse what never happened', async () => {
    await expect(
      log.reverse(dataSource.manager, {
        subjectId: TICKET,
        tenantId: TENANT,
        actor: 'the owner',
        actorType: 'staff',
        reason: 'nothing here',
      }),
    ).rejects.toThrow(/Nothing has happened/);
  });

  it('tells you when the current state was entered', async () => {
    // What "held too long" measures from — deliberately not the subject's
    // `updatedAt`, because editing a note must not restart the clock on a
    // device that has been waiting for a part since Tuesday.
    await reach(['received', 'diagnose']);

    const entered = await log.enteredCurrentStateAt(dataSource.manager, TICKET, TENANT);

    expect(entered).toBeInstanceOf(Date);
  });
});

describe('the transition log, against the installed time source', () => {
  afterEach(() => useTimeSource(systemTime));

  /*
   * In one transaction, under a clock that answers the same instant to every
   * move: the rows still read back in one order, at the source's time rather
   * than PostgreSQL's, and the reversal undoes the move that was made last.
   */
  it('keeps one order and reverses the last move when every move asks for the same instant', async () => {
    useTimeSource(fixedTime('2031-02-03T09:00:00Z'));

    await dataSource.transaction(async (manager) => {
      await log.record(manager, {
        subjectId: TICKET,
        tenantId: TENANT,
        from: null,
        trigger: 'diagnose',
        actor: 'ana',
        actorType: 'staff',
      });
      await log.record(manager, {
        subjectId: TICKET,
        tenantId: TENANT,
        from: 'received',
        trigger: 'diagnose',
        actor: 'ana',
        actorType: 'staff',
      });
      await log.record(manager, {
        subjectId: TICKET,
        tenantId: TENANT,
        from: 'diagnosed',
        trigger: 'repair',
        actor: 'ana',
        actorType: 'staff',
      });
    });

    const history = await log.history(dataSource.manager, TICKET, TENANT);
    expect(history.map((row) => row.toState)).toEqual(['received', 'diagnosed', 'repaired']);
    expect(history[0]?.occurredAt).toEqual(new Date('2031-02-03T09:00:00Z'));

    const reversed = await log.reverse(dataSource.manager, {
      subjectId: TICKET,
      tenantId: TENANT,
      actor: 'the owner',
      actorType: 'staff',
      reason: 'repaired the wrong device',
    });
    expect(reversed).toMatchObject({ from: 'repaired', to: 'diagnosed' });
  });
});

/**
 * A retention schedule inside an append-only table.
 *
 * The two obligations are both real and pull opposite ways: the row is
 * evidence of when somebody clocked in and must not be rewritten, while the
 * distance from the site recorded beside it is personal data with a published
 * expiry. Erasing that column is what `redactable` narrows the trigger to
 * permit — and the tests worth having are the ones showing it stayed narrow.
 */
describe('a table with a redactable column', () => {
  const TABLE = 'test_clock_events';
  const EVENT = '44444444-4444-4444-8444-444444444444';

  beforeEach(async () => {
    // Dropped rather than emptied: the trigger goes with the table, so each
    // test gets the SQL the package generates today rather than whatever a
    // previous run left behind.
    await dataSource.query(`DROP TABLE IF EXISTS "${TABLE}"`);
    await dataSource.query(`
      CREATE TABLE "${TABLE}" (
        "id" uuid NOT NULL,
        "employee" varchar(60) NOT NULL,
        "at" timestamptz NOT NULL,
        "metres_from_site" integer,
        CONSTRAINT "pk_${TABLE}" PRIMARY KEY ("id")
      )
    `);
    for (const statement of appendOnlySql(TABLE, { redactable: ['metres_from_site'] })) {
      await dataSource.query(statement);
    }
    await dataSource.query(
      `INSERT INTO "${TABLE}" ("id", "employee", "at", "metres_from_site")
       VALUES ($1, 'ana', now(), 40)`,
      [EVENT],
    );
  });

  const row = async () =>
    (
      await dataSource.query<Array<{ employee: string; metres_from_site: number | null }>>(
        `SELECT "employee", "metres_from_site" FROM "${TABLE}" WHERE "id" = $1`,
        [EVENT],
      )
    )[0];

  it('lets a sweep erase the column it names', async () => {
    await dataSource.query(`UPDATE "${TABLE}" SET "metres_from_site" = NULL WHERE "id" = $1`, [
      EVENT,
    ]);

    // The event survives the erasure. That is the whole point: the hours are
    // still evidence, and only the location trace has expired.
    expect(await row()).toEqual({ employee: 'ana', metres_from_site: null });
  });

  it('does not mind the sweep running twice', async () => {
    // An hourly sweep re-reaches rows it has already cleared, and an error
    // there is a worker restarting rather than a promise being kept.
    for (let pass = 0; pass < 2; pass += 1) {
      await expect(
        dataSource.query(`UPDATE "${TABLE}" SET "metres_from_site" = NULL WHERE "id" = $1`, [
          EVENT,
        ]),
      ).resolves.toBeDefined();
    }
  });

  it('refuses a value written into the redactable column', async () => {
    // Erasure only. A column that could be *rewritten* would let somebody move
    // an out-of-area clock-in inside the geofence after the fact.
    await expect(
      dataSource.query(`UPDATE "${TABLE}" SET "metres_from_site" = 5 WHERE "id" = $1`, [EVENT]),
    ).rejects.toThrow(/may be erased but not written/);
  });

  it('refuses an erasure smuggling a rewrite alongside it', async () => {
    await expect(
      dataSource.query(
        `UPDATE "${TABLE}" SET "metres_from_site" = NULL, "employee" = 'somebody else'
         WHERE "id" = $1`,
        [EVENT],
      ),
    ).rejects.toThrow(/append-only/);
  });

  it('still refuses an ordinary rewrite', async () => {
    await expect(
      dataSource.query(`UPDATE "${TABLE}" SET "employee" = 'somebody else' WHERE "id" = $1`, [
        EVENT,
      ]),
    ).rejects.toThrow(/append-only/);
  });

  it('refuses to generate SQL for something that is not a column name', () => {
    // Left to Postgres this becomes a trigger that refuses every update
    // including the redaction it was added for, blaming append-only rather than
    // the typo — a release away from the mistake.
    expect(() => appendOnlySql(TABLE, { redactable: ['metres_from_site; DROP TABLE x'] })).toThrow(
      /Not a column name/,
    );
  });
});

/**
 * A recipient's marks beside an append-only record.
 *
 * A report delivered to somebody is evidence of what happened and must not
 * be rewritten, while when its recipient read it is their own bookkeeping and
 * changes. `mutable` narrows the trigger to the record — and the tests worth
 * having are the ones showing the record stayed guarded, alone or beside a
 * redactable column.
 */
describe('a table with mutable columns', () => {
  const TABLE = 'test_delivered_reports';
  const REPORT = '55555555-5555-4555-8555-555555555555';

  beforeEach(async () => {
    await dataSource.query(`DROP TABLE IF EXISTS "${TABLE}"`);
    await dataSource.query(`
      CREATE TABLE "${TABLE}" (
        "id" uuid NOT NULL,
        "recipient" varchar(60) NOT NULL,
        "content" jsonb NOT NULL,
        "source_ip" varchar(45),
        "read_at" timestamptz,
        CONSTRAINT "pk_${TABLE}" PRIMARY KEY ("id")
      )
    `);
    for (const statement of appendOnlySql(TABLE, {
      mutable: ['read_at'],
      redactable: ['source_ip'],
    })) {
      await dataSource.query(statement);
    }
    await dataSource.query(
      `INSERT INTO "${TABLE}" ("id", "recipient", "content", "source_ip")
       VALUES ($1, 'ana', '{"outcome": "won"}', '203.0.113.7')`,
      [REPORT],
    );
  });

  const row = async () =>
    (
      await dataSource.query<
        Array<{ content: unknown; source_ip: string | null; read_at: Date | null }>
      >(`SELECT "content", "source_ip", "read_at" FROM "${TABLE}" WHERE "id" = $1`, [REPORT])
    )[0];
  const update = (set: string) =>
    dataSource.query(`UPDATE "${TABLE}" SET ${set} WHERE "id" = $1`, [REPORT]);

  it('lets a mark change, and change again, beside the redactable column left as it was', async () => {
    await update(`"read_at" = now()`);
    expect((await row())!.read_at).toBeInstanceOf(Date);
    await update(`"read_at" = NULL`);
    expect(await row()).toEqual({
      content: { outcome: 'won' },
      source_ip: '203.0.113.7',
      read_at: null,
    });
  });

  it('refuses a mark smuggling a rewrite of the record alongside it', async () => {
    await expect(update(`"read_at" = now(), "content" = '{"outcome": "lost"}'`)).rejects.toThrow(
      /append-only/,
    );
    expect((await row())!.read_at).toBeNull();
  });

  it('still refuses an ordinary rewrite of the record', async () => {
    await expect(update(`"recipient" = 'somebody else'`)).rejects.toThrow(/append-only/);
  });

  it('keeps the redactable column’s own rule: erased, never written', async () => {
    await update(`"source_ip" = NULL, "read_at" = now()`);
    expect((await row())!.source_ip).toBeNull();
    await expect(update(`"source_ip" = '198.51.100.1'`)).rejects.toThrow(
      /may be erased but not written/,
    );
  });

  it('says so when it names a column the table does not have, rather than blaming the record', async () => {
    await dataSource.query(`DROP TABLE IF EXISTS "${TABLE}"`);
    await dataSource.query(
      `CREATE TABLE "${TABLE}" ("id" uuid PRIMARY KEY, "read_at" timestamptz)`,
    );
    for (const statement of appendOnlySql(TABLE, { mutable: ['raed_at'] })) {
      await dataSource.query(statement);
    }
    await dataSource.query(`INSERT INTO "${TABLE}" ("id") VALUES ($1)`, [REPORT]);
    await expect(update(`"read_at" = now()`)).rejects.toThrow(/has no column raed_at/);
  });

  it('refuses a column both mutable and redactable, and anything that is not a column name', () => {
    expect(() => appendOnlySql(TABLE, { mutable: ['read_at'], redactable: ['read_at'] })).toThrow(
      /either redactable or mutable/,
    );
    expect(() => appendOnlySql(TABLE, { mutable: ['read_at; DROP TABLE x'] })).toThrow(
      /Not a column name/,
    );
  });
});
