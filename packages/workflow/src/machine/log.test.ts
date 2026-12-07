import { randomUUID } from 'node:crypto';
import { fixedTime, systemTime, useTimeSource } from '@birtalanrobert/clock';
import type { EntityManager } from 'typeorm';
import { afterEach, describe, expect, it } from 'vitest';
import { TransitionLog } from './log';
import { TransitionLogEntity } from './log.entity';
import { defineMachine } from './machine';

type State = 'received' | 'diagnosed' | 'repaired';
type Trigger = 'diagnose' | 'repair';
type Actor = 'staff';

class TicketTransition extends TransitionLogEntity {}

const MACHINE = defineMachine<State, Trigger, Actor>({
  states: ['received', 'diagnosed', 'repaired'],
  initial: 'received',
  terminal: ['repaired'],
  transitions: [
    { from: 'received', to: 'diagnosed', trigger: 'diagnose', by: ['staff'] },
    { from: 'diagnosed', to: 'repaired', trigger: 'repair', by: ['staff'] },
  ],
});

const TENANT = '11111111-1111-4111-8111-111111111111';
const TICKET = '22222222-2222-4222-8222-222222222222';

/**
 * The table, in memory, ordered the way PostgreSQL orders it: by time, then by
 * a random UUID. A tie on time is therefore a coin toss here exactly as it is
 * there, which is what these tests need to show never happens. The real table
 * is exercised in `log.integration.test.ts`.
 */
function memoryManager() {
  const rows: TransitionLogEntity[] = [];

  const manager = {
    find: async (
      _entity: unknown,
      options: {
        where: { subjectId: string; tenantId: string };
        order: { occurredAt: 'ASC' | 'DESC' };
        take?: number;
      },
    ) => {
      const direction = options.order.occurredAt === 'ASC' ? 1 : -1;
      const found = rows
        .filter(
          (row) =>
            row.subjectId === options.where.subjectId && row.tenantId === options.where.tenantId,
        )
        .sort(
          (a, b) =>
            direction * (a.occurredAt.getTime() - b.occurredAt.getTime() || (a.id < b.id ? -1 : 1)),
        );
      return options.take ? found.slice(0, options.take) : found;
    },
    getRepository: () => ({
      create: (values: Partial<TransitionLogEntity>) => ({ id: randomUUID(), ...values }),
      save: async (row: TransitionLogEntity) => {
        rows.push(row);
        return row;
      },
    }),
  } as unknown as EntityManager;

  return { rows, manager };
}

describe('the transition log, against the installed time source', () => {
  afterEach(() => useTimeSource(systemTime));

  const log = new TransitionLog<State, Trigger, Actor>(MACHINE, TicketTransition);
  const move = (from: State | null, trigger: Trigger) => ({
    subjectId: TICKET,
    tenantId: TENANT,
    from,
    trigger,
    actor: 'ana',
    actorType: 'staff' as const,
  });

  it('records a move at the time the source gives', async () => {
    useTimeSource(fixedTime('2031-02-03T09:00:00Z'));
    const { manager } = memoryManager();

    await log.record(manager, move(null, 'diagnose'));

    expect(await log.enteredCurrentStateAt(manager, TICKET, TENANT)).toEqual(
      new Date('2031-02-03T09:00:00Z'),
    );
  });

  /**
   * A fixed clock answers the same instant to every move, and products make
   * two moves in one breath. Either way the history must still have one order,
   * or `reverse` undoes whichever move the random id happened to favour.
   */
  it('keeps one order, and reverses the last move, when the clock answers the same instant', async () => {
    useTimeSource(fixedTime('2031-02-03T09:00:00Z'));
    const { manager } = memoryManager();

    await log.record(manager, move(null, 'diagnose'));
    await log.record(manager, move('received', 'diagnose'));
    await log.record(manager, move('diagnosed', 'repair'));

    const history = await log.history(manager, TICKET, TENANT);
    expect(history.map((row) => row.toState)).toEqual(['received', 'diagnosed', 'repaired']);
    expect(history.map((row) => row.occurredAt.toISOString())).toEqual([
      '2031-02-03T09:00:00.000Z',
      '2031-02-03T09:00:00.001Z',
      '2031-02-03T09:00:00.002Z',
    ]);

    const reversed = await log.reverse(manager, {
      subjectId: TICKET,
      tenantId: TENANT,
      actor: 'the owner',
      actorType: 'staff',
      reason: 'repaired the wrong device',
    });
    expect(reversed).toMatchObject({ from: 'repaired', to: 'diagnosed' });
  });

  it('follows the source again once it has moved past the previous move', async () => {
    const clock = fixedTime('2031-02-03T09:00:00Z');
    useTimeSource(clock);
    const { manager } = memoryManager();

    await log.record(manager, move(null, 'diagnose'));
    clock.advance(60 * 60_000);
    await log.record(manager, move('received', 'diagnose'));

    expect(await log.enteredCurrentStateAt(manager, TICKET, TENANT)).toEqual(
      new Date('2031-02-03T10:00:00Z'),
    );
  });
});
