import { CreatedAt, deleteGuardSql, dropDeleteGuardSql } from '@birtalanrobert/database';
import { Column, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * Every state change, append-only — as a base class rather than a table.
 *
 * The shape is shared; the table is not. Each product owns its own
 * (`request_transitions`, `ticket_transitions`) so it can foreign-key to its
 * subject, cascade on delete, and carry its own row-level security policy —
 * none of which is possible in one table shared across products, and all of
 * which is the difference between a log that is maintained and one that
 * accumulates orphans.
 *
 * ```ts
 * @Entity('ticket_transitions')
 * @Index('ix_ticket_transitions_subject', ['subjectId', 'occurredAt'])
 * export class TicketTransition extends TransitionLogEntity {}
 * ```
 */
export abstract class TransitionLogEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  @Index()
  tenantId!: string;

  /** The ticket, request or order this happened to. */
  @Column({ type: 'uuid' })
  subjectId!: string;

  /** Null for the move that created the subject — there was nothing before it. */
  @Column({ type: 'varchar', length: 48, nullable: true })
  fromState!: string | null;

  @Column({ type: 'varchar', length: 48 })
  toState!: string;

  @Column({ type: 'varchar', length: 48 })
  trigger!: string;

  /**
   * Free string, not a foreign key.
   *
   * The actor is frequently the system, and frequently somebody with no account
   * by design — a customer following a signed link. A foreign key here would
   * force an account to exist for the sake of the log, which is the tail
   * wagging the product.
   */
  @Column({ type: 'varchar', length: 160 })
  actor!: string;

  /** Which kind of actor, in this lifecycle's own vocabulary. */
  @Column({ type: 'varchar', length: 32 })
  actorType!: string;

  /**
   * Why, in the person's own words.
   *
   * Optional for an ordinary move and **required for a reversal**, enforced by
   * the service rather than by the column: a reversal with no reason is an
   * unexplained rewriting of history, which is exactly what a log exists to
   * prevent.
   */
  @Column({ type: 'text', nullable: true })
  reason!: string | null;

  /**
   * Set on a reversal, naming the transition it undoes.
   *
   * A reversal is recorded as a new row rather than by deleting the mistaken
   * one. The mistake is part of what happened, and a log that can be tidied is
   * not evidence of anything.
   */
  @Column({ type: 'uuid', nullable: true })
  reverses!: string | null;

  @Column({ type: 'jsonb', nullable: true })
  detail!: Record<string, unknown> | null;

  /**
   * When it happened, from the process's time source — and strictly after the
   * subject's previous move.
   *
   * `TransitionLog` writes it, from `now()` in `@birtalanrobert/clock`, so a
   * test that fixes the time or a local environment that moves it forward sees
   * moves happen at that time rather than at PostgreSQL's. Two moves of one
   * subject can easily ask for the same instant: a fixed test clock answers
   * the same millisecond every time, and products write two moves in one
   * breath on ordinary paths — an order opened and confirmed, a request
   * created and immediately submitted. `reverse` finds the last move with
   * `ORDER BY occurred_at DESC, id DESC`, and with a tie the id is a random
   * UUID rather than a tie-break, so the wrong move would be undone, silently.
   * That is why `TransitionLog` stamps each move at least a millisecond after
   * the one before it, which a JavaScript `Date` can represent exactly.
   *
   * The column's own default is only for a row written by something other
   * than this ORM. Give it `clock_timestamp()`, never `now()`: in PostgreSQL
   * `now()` is the *transaction's* start time, identical for every row written
   * inside it.
   *
   * ```sql
   * "occurred_at" timestamptz NOT NULL DEFAULT clock_timestamp()
   * ```
   */
  @CreatedAt()
  occurredAt!: Date;
}

/** What an append-only table may still permit. */
export interface AppendOnlyOptions {
  /**
   * Columns a retention sweep may set to `NULL`, and nothing else.
   *
   * Append-only and a retention schedule pull against each other: the row is
   * evidence and must not be rewritten, while one *column* of it — a location
   * trace, a photograph, an IP address — is personal data with a published
   * expiry date. Without this the only way to keep the promise is to drop the
   * trigger, sweep, and put it back, which is an operation performed under
   * time pressure on production and sometimes forgotten halfway.
   *
   * So the erasure is narrowed rather than the protection removed. An update is
   * permitted only when every named column ends up `NULL` and every other
   * column is byte-for-byte what it was. Nulling an already-null column is
   * allowed, so a sweep that runs twice is not an error.
   */
  readonly redactable?: readonly string[];

  /**
   * Columns that are not the record but somebody's marks on it, which may
   * change freely: when its recipient read it, the labels they gave it,
   * whether they archived it.
   *
   * A delivered notice, a report, a receipt is evidence and must not be
   * rewritten, while its reader's own bookkeeping beside it changes all the
   * time. Without this the marks have to move to a table of their own, or the
   * trigger has to go — and the first is a join on every list and every
   * unread count for a promise the trigger could have kept by itself.
   *
   * So the protection is narrowed to the record. An update is permitted when
   * every column outside `mutable` — and outside `redactable`, which keeps its
   * own rule — is byte-for-byte what it was. A column cannot be both.
   */
  readonly mutable?: readonly string[];

  /**
   * Refuse deletion too, except by the role that runs retention sweeps.
   *
   * The stronger promise, for a product that erases a subject through its
   * sweep rather than by deleting it in place: the application role can then
   * neither rewrite nor remove history, and the sweep still removes what the
   * retention schedule says must go. Without it, deletes are allowed, for the
   * reason the function below gives.
   */
  readonly refuseDelete?: { readonly sweepRole: string };
}

/**
 * Makes a transition table refuse updates.
 *
 * The same shape `enableRlsSql` has, and for the same reason: the SQL belongs
 * beside the thing it protects, and a product writing it by hand writes it
 * slightly differently each time. A trigger rather than a revoked privilege,
 * because the application role owns the table and an owner cannot be denied by
 * a grant.
 *
 * **Updates only. Deletes are deliberately allowed**, and the reason is
 * erasure: a transition table carries `subject_id` and almost always a foreign
 * key with `ON DELETE CASCADE`, so blocking deletes would mean a customer's
 * right to erasure could not be honoured without first dropping this trigger —
 * an operation somebody performs under pressure, on production, and sometimes
 * forgets to put back.
 *
 * The property that matters is that history cannot be *rewritten*. Removing a
 * subject and everything about it is a different operation, it is one the law
 * requires to work, and it leaves no misleading record behind — which a
 * silently edited actor or reason does.
 *
 * `redactable` is the same argument applied to one column rather than one row,
 * and `mutable` keeps the record append-only while its reader's marks beside
 * it change; see {@link AppendOnlyOptions}.
 *
 * **A DELETE is permitted unless `refuseDelete` names a sweep role, and that is
 * the whole of what "append-only" means here by default.** It has to be: these tables carry a foreign key to their subject with
 * `ON DELETE CASCADE` in every product that uses them, so refusing deletes
 * would mean a customer's right to erasure could not be honoured without
 * dropping this trigger first — done under time pressure, on production, and
 * sometimes not put back. Removing a subject and everything recorded about it
 * leaves no misleading record behind; a silently edited actor does.
 *
 * Stated here rather than only in the integration test, because somebody
 * reading the name will otherwise assume the stronger promise and write a
 * migration, or a test, against a guarantee this deliberately does not make.
 */
export function appendOnlySql(table: string, options: AppendOnlyOptions = {}): string[] {
  const guard = `${table}_immutable`;
  const redactable = options.redactable ?? [];
  const mutable = options.mutable ?? [];

  /*
   * Checked here rather than left to Postgres, because the failure is otherwise
   * both late and misleading: a misspelled column makes `to_jsonb(NEW) -> …`
   * answer SQL NULL, the guard refuses every update including the redaction it
   * was added for, and the message names append-only rather than the typo.
   */
  for (const [kind, columns] of [
    ['Redactable', redactable],
    ['Mutable', mutable],
  ] as const) {
    for (const column of columns) {
      if (!/^[a-z_][a-z0-9_]*$/i.test(column)) {
        throw new Error(
          `Not a column name: '${column}'. ${kind} columns are unquoted identifiers.`,
        );
      }
    }
  }
  const both = mutable.filter((column) => redactable.includes(column));
  if (both.length > 0) {
    throw new Error(
      `A column is either redactable or mutable, not both: ${both.join(', ')}. ` +
        'A mutable column may be erased already; naming it redactable too would forbid writing it.',
    );
  }

  const refuse = `RAISE EXCEPTION '${table} is append-only; % is not permitted', TG_OP
          USING ERRCODE = 'restrict_violation';`;

  const list = (columns: readonly string[]) =>
    `ARRAY[${columns.map((column) => `'${column}'`).join(', ')}]::text[]`;

  /*
   * Three shapes rather than one general one, so a table with nothing
   * redactable or mutable, or only redactable columns, keeps exactly the
   * function it had. The general form permits an update that changes nothing
   * at all — harmless, but a difference, and a table protecting evidence is the
   * wrong place to introduce one nobody asked for.
   */
  const body =
    mutable.length > 0
      ? `DECLARE
        redactable constant text[] := ${list(redactable)};
        mutable constant text[] := ${list(mutable)};
        named text;
      BEGIN
        -- A column named here that the table does not have would leave its
        -- real namesake guarded and every update to it refused as append-only,
        -- blaming the record rather than the typo: said here instead.
        FOREACH named IN ARRAY redactable || mutable LOOP
          IF NOT (to_jsonb(NEW) ? named) THEN
            RAISE EXCEPTION '${table} has no column %, which its guard names', named
              USING ERRCODE = 'undefined_column';
          END IF;
        END LOOP;

        -- The record first: everything outside the marks and the erasable.
        IF TG_OP = 'UPDATE'
           AND (to_jsonb(NEW) - redactable - mutable) = (to_jsonb(OLD) - redactable - mutable) THEN
          -- A redactable column may stay as it was, or be erased; never written.
          FOREACH named IN ARRAY redactable LOOP
            IF (to_jsonb(NEW) -> named) IS DISTINCT FROM (to_jsonb(OLD) -> named)
               AND (to_jsonb(NEW) -> named) IS DISTINCT FROM 'null'::jsonb THEN
              RAISE EXCEPTION '${table}.% may be erased but not written', named
                USING ERRCODE = 'restrict_violation';
            END IF;
          END LOOP;

          RETURN NEW;
        END IF;

        ${refuse}
      END;`
      : redactable.length === 0
        ? `BEGIN
        ${refuse}
      END;`
        : `DECLARE
        redactable constant text[] := ARRAY[${redactable.map((column) => `'${column}'`).join(', ')}];
        erased text;
      BEGIN
        -- Everything outside the redactable set first, and the order is the
        -- message rather than the outcome: checked the other way round, an
        -- ordinary rewrite of some unrelated column is still refused but is
        -- refused for leaving the *location* untouched, which sends whoever
        -- reads the log looking at the wrong column. jsonb equality ignores key
        -- order, and both sides are converted the same way, so this compares
        -- values rather than two renderings.
        IF TG_OP = 'UPDATE' AND (to_jsonb(NEW) - redactable) = (to_jsonb(OLD) - redactable) THEN
          FOREACH erased IN ARRAY redactable LOOP
            IF (to_jsonb(NEW) -> erased) IS DISTINCT FROM 'null'::jsonb THEN
              RAISE EXCEPTION '${table}.% may be erased but not written', erased
                USING ERRCODE = 'restrict_violation';
            END IF;
          END LOOP;

          RETURN NEW;
        END IF;

        ${refuse}
      END;`;

  return [
    `CREATE OR REPLACE FUNCTION ${guard}() RETURNS trigger AS $$
      ${body}
      $$ LANGUAGE plpgsql`,
    `CREATE TRIGGER ${table}_no_rewrite
       BEFORE UPDATE ON "${table}"
       FOR EACH ROW EXECUTE FUNCTION ${guard}()`,
    ...(options.refuseDelete
      ? deleteGuardSql(table, { exceptRole: options.refuseDelete.sweepRole })
      : []),
  ];
}

export function dropAppendOnlySql(table: string): string[] {
  return [
    ...dropDeleteGuardSql(table),
    `DROP TRIGGER IF EXISTS ${table}_no_rewrite ON "${table}"`,
    `DROP FUNCTION IF EXISTS ${table}_immutable()`,
  ];
}
