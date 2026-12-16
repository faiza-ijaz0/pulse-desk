import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Database } from '../client.ts';
import { currentDbContext, dbContext, runWithDbContext } from '../db-context.ts';
import { SEED_ORGANIZATIONS } from './data.ts';
import { seedDatabase } from './seed.ts';

// No database: a stand-in for Prisma records every `tx.<model>.<operation>(args)` call the
// seed makes, and answers creates with a fresh ID. Raw SQL (`tx.$executeRaw` / `tx.$queryRaw`)
// is recorded too, and the gate read answers with `gate` (null: no gate row).
type Call = {
  model: string;
  operation: string;
  args: { data?: Record<string, unknown> };
  sql?: string;
};
type Gate = { state: 'DORMANT' | 'ACTIVE'; contractVersion: number } | null;

function recordingDatabase(gate: Gate = { state: 'ACTIVE', contractVersion: 1 }) {
  const calls: Call[] = [];
  const options: unknown[] = [];
  const raw = (operation: string) => (strings: TemplateStringsArray) => {
    const sql = strings.join('?').replace(/\s+/g, ' ').trim();
    calls.push({ model: '$raw', operation, args: {}, sql });
    if (operation === '$queryRaw') return Promise.resolve(gate ? [gate] : []);
    return Promise.resolve(0);
  };
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_target, operation: string) => (args: Call['args']) => {
          calls.push({ model: name, operation, args });
          return Promise.resolve(operation.endsWith('Many') ? { count: 0 } : { id: randomUUID() });
        },
      },
    );
  const tx = new Proxy(
    {},
    { get: (_target, name: string) => (name.startsWith('$') ? raw(name) : model(name)) },
  );
  const db = {
    $transaction: (fn: (t: unknown) => Promise<unknown>, opts: unknown) => {
      options.push(opts);
      return fn(tx);
    },
  };
  return { db: db as unknown as Database, calls, options };
}

const seed = (db: Database) =>
  seedDatabase(db, { passwordHash: 'not-a-real-hash', now: new Date('2026-10-20T08:00:00Z') });

const ticketData = (calls: Call[]) =>
  calls.filter((c) => c.model === 'ticket' && c.operation === 'create').map((c) => c.args.data);

describe('development seed: ticket events', () => {
  it('records each seeded ticket’s CREATED event as PulseDesk’s (SYSTEM, without a user)', async () => {
    const { db, calls } = recordingDatabase();
    await seed(db);

    const events = calls.filter((c) => c.model === 'ticketEvent').map((c) => c.args.data);
    const tickets = SEED_ORGANIZATIONS.reduce((n, org) => n + org.tickets.length, 0);
    expect(events).toHaveLength(tickets);
    for (const event of events) {
      expect(event).toMatchObject({ type: 'CREATED', actorType: 'SYSTEM' });
      // TicketEvent_system_actor_check: a SYSTEM event never names a user.
      expect(event?.actorUserId ?? null).toBeNull();
    }
  });
});

describe('development seed: the SLA pause gate (M9)', () => {
  it('locks the Ticket table, then reads the gate, before writing anything, at READ COMMITTED', async () => {
    const { db, calls, options } = recordingDatabase();
    await seed(db);

    // ROW EXCLUSIVE: conflicts with activation's EXCLUSIVE, not with API ticket writes.
    expect(calls[0]?.sql).toBe('LOCK TABLE "Ticket" IN ROW EXCLUSIVE MODE');
    expect(calls[1]?.operation).toBe('$queryRaw');
    expect(calls[1]?.sql).toMatch(/FROM "SlaPauseGate" WHERE "id" = 1 FOR SHARE$/);
    expect(calls.slice(2).every((c) => c.model !== '$raw')).toBe(true);
    expect(options).toEqual([{ timeout: 30_000, isolationLevel: 'ReadCommitted' }]);
  });

  it('ACTIVE: every seeded PENDING ticket carries a pause start, and no other ticket does', async () => {
    const { db, calls } = recordingDatabase({ state: 'ACTIVE', contractVersion: 1 });
    await seed(db);

    const tickets = ticketData(calls);
    const pending = tickets.filter((t) => t?.status === 'PENDING');
    expect(pending.length).toBeGreaterThan(0);
    for (const t of pending) expect(t?.slaPausedAt).toBeInstanceOf(Date);
    for (const t of tickets.filter((t) => t?.status !== 'PENDING')) {
      expect(t?.slaPausedAt).toBeNull();
    }
  });

  it('DORMANT: no seeded ticket carries a pause start; everything else is identical', async () => {
    const active = recordingDatabase({ state: 'ACTIVE', contractVersion: 1 });
    const dormant = recordingDatabase({ state: 'DORMANT', contractVersion: 1 });
    await seed(active.db);
    await seed(dormant.db);

    // IDs are fresh per run; every other field must match except the pause start.
    const withoutPause = (calls: Call[]) =>
      ticketData(calls).map((t) => {
        const {
          organizationId,
          customerId,
          assigneeUserId,
          teamId,
          slaPolicyId,
          slaPausedAt,
          ...rest
        } = t ?? {};
        return {
          ...rest,
          hasAssignee: assigneeUserId !== null,
          hasTeam: teamId !== null,
          ids: [organizationId, customerId, slaPolicyId].every((id) => typeof id === 'string'),
          pauseless: slaPausedAt === null || slaPausedAt instanceof Date,
        };
      });
    for (const t of ticketData(dormant.calls)) expect(t?.slaPausedAt).toBeNull();
    expect(withoutPause(dormant.calls)).toEqual(withoutPause(active.calls));
  });

  it.each([
    ['missing', null, /gate is missing/],
    ['on another contract', { state: 'ACTIVE', contractVersion: 2 } as const, /contract 2/],
  ])(
    'refuses to seed when the gate is %s, before writing anything',
    async (_label, gate, error) => {
      const { db, calls } = recordingDatabase(gate);
      await expect(seed(db)).rejects.toThrow(error);
      expect(calls.filter((c) => c.model !== '$raw')).toEqual([]);
    },
  );

  it('never writes the gate', async () => {
    const { db, calls } = recordingDatabase();
    await seed(db);
    expect(calls.filter((c) => /SlaPauseGate/i.test(c.model))).toEqual([]);
    expect(calls.filter((c) => c.sql && /UPDATE|INSERT/i.test(c.sql))).toEqual([]);
  });
});

describe('development seed: database context (Phase 3, M2.5)', () => {
  it('runs its one transaction as the system operation seed, and leaves no context behind', async () => {
    const { db } = recordingDatabase();
    const seen: string[] = [];
    type Transactional = {
      $transaction(fn: (t: unknown) => Promise<unknown>, opts: unknown): Promise<unknown>;
    };
    const inner = db as unknown as Transactional;
    const scoped = {
      $transaction: (fn: (t: unknown) => Promise<unknown>, opts: unknown) => {
        const c = currentDbContext();
        seen.push(c.kind === 'system' ? `system:${c.operation}` : c.kind);
        return inner.$transaction(fn, opts);
      },
    } as unknown as Database;
    await seed(scoped);
    expect(seen).toEqual(['system:seed']);
    expect(currentDbContext().kind).toBe('none');
  });

  it('refuses to run inside a tenant context: the seed never inherits a tenant scope', async () => {
    const { db } = recordingDatabase();
    await expect(
      runWithDbContext(dbContext.tenant(randomUUID(), null), () => seed(db)),
    ).rejects.toThrow(/tenant context cannot switch to a system context/);
  });
});
