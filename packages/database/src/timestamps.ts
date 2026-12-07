import { now } from '@birtalanrobert/clock';
import {
  Column,
  EventSubscriber,
  type ColumnOptions,
  type EntityMetadata,
  type EntitySubscriberInterface,
  type InsertEvent,
  type ObjectLiteral,
  type UpdateEvent,
} from 'typeorm';

/**
 * When a row was written, from the process's time source.
 *
 * TypeORM's `@CreateDateColumn` and `@UpdateDateColumn` leave the value to the
 * database — `DEFAULT now()` on insert, and `SET updated_at = CURRENT_TIMESTAMP`
 * appended to every update — so a row's time came from PostgreSQL's clock while
 * everything else came from the process's. A test that fixed the time, or a
 * local environment that moved it forward, then saw sessions written "now"
 * expire in the past. These columns are filled by `TimestampSubscriber` from
 * `now()` instead, on every insert and update the ORM makes, including the
 * query-builder ones.
 *
 * The column keeps `DEFAULT now()`, so a row written by something that is not
 * this ORM — a migration's backfill, a person at a `psql` prompt — still gets a
 * time, and the schema a migration created is unchanged.
 */
type Marked = { readonly created: Set<string>; readonly updated: Set<string> };

const marks = new WeakMap<object, Marked>();

function markOf(target: object): Marked {
  let marked = marks.get(target);
  if (!marked) {
    marked = { created: new Set(), updated: new Set() };
    marks.set(target, marked);
  }
  return marked;
}

/** Set once, when the row is inserted. */
export function CreatedAt(options: ColumnOptions = {}): PropertyDecorator {
  return (target, property) => {
    markOf(target.constructor).created.add(String(property));
    Column({ type: 'timestamptz', default: () => 'now()', ...options })(target, property);
  };
}

/** Set when the row is inserted, and again on every update. */
export function UpdatedAt(options: ColumnOptions = {}): PropertyDecorator {
  return (target, property) => {
    markOf(target.constructor).updated.add(String(property));
    Column({ type: 'timestamptz', default: () => 'now()', ...options })(target, property);
  };
}

/** The marked properties of an entity, its ancestors' included. */
function markedColumns(metadata: EntityMetadata): Marked {
  const created = new Set<string>();
  const updated = new Set<string>();

  for (const column of metadata.columns) {
    const target = column.target;
    if (typeof target !== 'function') continue;

    const marked = marks.get(target);
    if (marked?.created.has(column.propertyName)) created.add(column.propertyName);
    if (marked?.updated.has(column.propertyName)) updated.add(column.propertyName);
  }

  return { created, updated };
}

/**
 * Fills `@CreatedAt` and `@UpdatedAt` columns from the time source.
 *
 * Registered by `buildDataSourceOptions`, so every data source built by this
 * package has it. A value the caller set explicitly is kept on insert — an
 * import that preserves when something originally happened is ordinary — and
 * `@UpdatedAt` is always moved to now on update, because that is what it means.
 */
@EventSubscriber()
export class TimestampSubscriber implements EntitySubscriberInterface {
  beforeInsert(event: InsertEvent<ObjectLiteral>): void {
    if (!event.entity) return;
    const { created, updated } = markedColumns(event.metadata);
    const at = now();

    for (const property of [...created, ...updated]) {
      if (event.entity[property] === undefined || event.entity[property] === null) {
        event.entity[property] = new Date(at);
      }
    }
  }

  beforeUpdate(event: UpdateEvent<ObjectLiteral>): void {
    if (!event.entity) return;
    const { updated } = markedColumns(event.metadata);
    const at = now();

    for (const property of updated) {
      event.entity[property] = new Date(at);
    }
  }
}
