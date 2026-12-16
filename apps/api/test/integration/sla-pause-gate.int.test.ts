import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Clock } from '../../src/lib/clock.ts';
import { createLogger } from '../../src/lib/logger.ts';
import {
  createSlaPauseGateRepository,
  DEFAULT_GATE_LOCK_OPTIONS,
  type GateScope,
  type SlaPauseGateRepository,
} from '../../src/modules/sla/sla-pause-gate.repository.ts';
import { createSlaPauseGateService } from '../../src/modules/sla/sla-pause-gate.service.ts';
import { createSlaSweepRepository } from '../../src/modules/sla/sla-sweep.repository.ts';
import { createSlaSweepService } from '../../src/modules/sla/sla-sweep.service.ts';
import { createTicketsRepository } from '../../src/modules/tickets/tickets.repository.ts';
import {
  type AppDatabase,
  buildIntegrationApp,
  cleanupTestData,
  createAppTestDb,
  createFixtureTestDb,
  inTenantOf,
  type FixtureDatabase,
  type RegisteredOwner,
  registerOwner,
  signIn,
} from './helpers.ts';

// M9: the SLA pause gate against real PostgreSQL — activation and deactivation under their
// locks, every failure rolling back to the exact prior state, ticket writes and the breach
// sweep across a gate change, the M8 CHECK against old-style (A0) writes, and the documented
// cross-instance clock-skew limitation, asserted exactly.
//
// The gate is global. Global setup leaves it ACTIVE; this file starts every test from a
// DORMANT gate with only its own organization's tickets, and restores ACTIVE at the end.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const silent = createLogger({ level: 'silent', version: 'test' });

let db: FixtureDatabase;
let appDb: AppDatabase;
let org: RegisteredOwner & { customerId: string; policyId: string };
let nextNumber = 70_000;

const fixed = (at: Date): Clock => ({ now: () => at });

function gateService(
  clock: Clock,
  repository: SlaPauseGateRepository = createSlaPauseGateRepository(appDb),
) {
  return createSlaPauseGateService({ repository, clock, logger: silent });
}

/** A repository whose gate scope is altered by `override` (fault injection, pauses). */
function wrapped(
  override: (scope: GateScope) => GateScope,
  inner: SlaPauseGateRepository = createSlaPauseGateRepository(appDb),
): SlaPauseGateRepository {
  return { ...inner, withGateLock: (fn) => inner.withGateLock((scope) => fn(override(scope))) };
}

async function gateRow() {
  const rows = await db.$queryRaw<
    {
      state: string;
      contractVersion: number;
      activatedAt: Date | null;
      deactivatedAt: Date | null;
    }[]
  >`SELECT "state"::text AS "state", "contractVersion", "activatedAt", "deactivatedAt"
    FROM "SlaPauseGate"`;
  return rows;
}

type TicketSetup = {
  status?: 'OPEN' | 'PENDING';
  createdAt?: Date;
  resolutionDueAt?: Date | null;
  slaPausedAt?: Date | null;
};

async function ticketIn(setup: TicketSetup = {}) {
  const createdAt = setup.createdAt ?? new Date(Date.now() - 10 * MINUTE);
  return db.ticket.create({
    data: {
      organizationId: org.organizationId,
      number: nextNumber++,
      subject: 'SLA pause gate',
      customerId: org.customerId,
      slaPolicyId: org.policyId,
      status: setup.status ?? 'PENDING',
      priority: 'NORMAL',
      createdAt,
      updatedAt: createdAt,
      firstResponseDueAt: null,
      firstRespondedAt: createdAt,
      resolutionDueAt:
        setup.resolutionDueAt === undefined
          ? new Date(createdAt.getTime() + 8 * 60 * MINUTE)
          : setup.resolutionDueAt,
      slaPausedAt: setup.slaPausedAt ?? null,
    },
  });
}

function stored(id: string) {
  return db.ticket.findUniqueOrThrow({
    where: { organizationId_id: { organizationId: org.organizationId, id } },
  });
}

/** Everything a gate change may touch, for "nothing changed" assertions. */
async function snapshot() {
  const tickets = await db.ticket.findMany({
    where: { organizationId: org.organizationId },
    orderBy: { number: 'asc' },
    select: {
      id: true,
      status: true,
      slaPausedAt: true,
      slaPausedMs: true,
      resolutionDueAt: true,
      resolutionBreachedAt: true,
      updatedAt: true,
    },
  });
  return { gate: await gateRow(), tickets };
}

async function deleteOwnTickets() {
  await db.ticketEvent.deleteMany({ where: { organizationId: org.organizationId } });
  await db.ticket.deleteMany({ where: { organizationId: org.organizationId } });
}

/** A DORMANT gate and no tickets of ours: the starting point of every test. */
async function dormantAndEmpty() {
  await deleteOwnTickets();
  const outcome = await gateService(fixed(new Date())).deactivate();
  expect(['deactivated', 'noop']).toContain(outcome.kind);
}

beforeAll(async () => {
  db = createFixtureTestDb();
  appDb = createAppTestDb();
  await cleanupTestData(db);
  const app = buildIntegrationApp(appDb).app;
  const owner = await registerOwner(app, 'sla-pause-gate');
  const customer = await db.customer.create({
    data: { organizationId: owner.organizationId, email: 'sla-pause-gate@example.com' },
  });
  const policy = await db.slaPolicy.findFirstOrThrow({
    where: { organizationId: owner.organizationId, isDefault: true },
  });
  org = { ...owner, customerId: customer.id, policyId: policy.id };
}, 60_000);

beforeEach(dormantAndEmpty);

afterAll(async () => {
  await cleanupTestData(db);
  // Leave the gate ACTIVE, as global setup did, for the files that run after this one.
  const outcome = await gateService(fixed(new Date())).activate();
  expect(['activated', 'noop']).toContain(outcome.kind);
  await db.$disconnect();
  await appDb.$disconnect();
});

describe('activation', () => {
  it('stamps unstamped PENDING tickets with the injected clock, touching nothing else', async () => {
    const pending = await ticketIn({ status: 'PENDING' });
    const open = await ticketIn({ status: 'OPEN' });
    const before = await snapshot();
    const T = new Date('2026-11-30T09:15:00.123Z');

    expect(await gateService(fixed(T)).activate()).toEqual({
      kind: 'activated',
      at: T,
      stampedTickets: 1,
    });

    expect((await gateRow())[0]).toMatchObject({ state: 'ACTIVE', activatedAt: T });
    const after = await snapshot();
    expect(after.tickets).toEqual(
      before.tickets.map((t) => (t.id === pending.id ? { ...t, slaPausedAt: T } : t)),
    );
    expect((await stored(open.id)).slaPausedAt).toBeNull();
  });

  it('is a no-op when already ACTIVE; deactivation is a no-op when already DORMANT', async () => {
    const gate = gateService(fixed(new Date()));
    expect(await gate.deactivate()).toEqual({ kind: 'noop', reason: 'already_dormant' });
    expect((await gate.activate()).kind).toBe('activated');
    const before = await snapshot();
    expect(await gate.activate()).toEqual({ kind: 'noop', reason: 'already_active' });
    expect(await snapshot()).toEqual(before);
  });
});

describe('failed activation leaves the gate and every ticket exactly as they were', () => {
  it('when the Ticket table lock times out behind a held row lock', async () => {
    const ticket = await ticketIn({ status: 'PENDING' });
    const before = await snapshot();
    const impatient = createSlaPauseGateRepository(appDb, {
      ...DEFAULT_GATE_LOCK_OPTIONS,
      lockTimeoutMs: 200,
    });

    await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Ticket" WHERE "id" = ${ticket.id}::uuid FOR UPDATE`;
        await expect(gateService(fixed(new Date()), impatient).activate()).rejects.toThrow(
          /lock timeout/i,
        );
      },
      { timeout: 10_000 },
    );

    expect(await snapshot()).toEqual(before);
  });

  it('when the precondition fails (a pause start under a DORMANT gate): refused, never repaired', async () => {
    await ticketIn({ status: 'PENDING' });
    // Out-of-band write, breaking I2 on purpose.
    await ticketIn({ status: 'PENDING', slaPausedAt: new Date(Date.now() - MINUTE) });
    const before = await snapshot();

    expect(await gateService(fixed(new Date())).activate()).toEqual({
      kind: 'refused',
      violations: ['dormant_with_pause_starts'],
    });
    expect(await snapshot()).toEqual(before);
    // Deactivation refuses it too.
    expect((await gateService(fixed(new Date())).deactivate()).kind).toBe('refused');
    await deleteOwnTickets();
  });

  it('when a fault strikes after the tickets were stamped', async () => {
    await ticketIn({ status: 'PENDING' });
    await ticketIn({ status: 'PENDING' });
    const before = await snapshot();
    const faulty = wrapped((scope) => ({
      ...scope,
      async stampPendingTickets(at) {
        const stamped = await scope.stampPendingTickets(at);
        expect(stamped).toBe(2);
        throw new Error('injected fault after stamping');
      },
    }));

    await expect(gateService(fixed(new Date()), faulty).activate()).rejects.toThrow(
      'injected fault after stamping',
    );
    expect(await snapshot()).toEqual(before);
  });

  it('when the gate update changes no row', async () => {
    await ticketIn({ status: 'PENDING' });
    const before = await snapshot();
    const wrongFrom = wrapped((scope) => ({
      ...scope,
      setGate: (_from, to, at) => scope.setGate('ACTIVE', to, at),
    }));

    await expect(gateService(fixed(new Date()), wrongFrom).activate()).rejects.toThrow(
      /changed 0 rows/,
    );
    expect(await snapshot()).toEqual(before);
  });
});

describe('deactivation', () => {
  it('ends every running pause at one captured instant and leaves no pause start', async () => {
    const T = new Date();
    const a = await ticketIn({ status: 'PENDING' });
    const b = await ticketIn({ status: 'PENDING' });
    await gateService(fixed(T)).activate();
    const before = await snapshot();
    const end = new Date(T.getTime() + 90 * SECOND);
    let calls = 0;
    const clock: Clock = {
      now: () => new Date(end.getTime() + calls++ * SECOND), // would move if asked twice
    };

    expect(await gateService(clock).deactivate()).toEqual({
      kind: 'deactivated',
      at: end,
      endedPauses: 2,
      unstampedPendingTickets: 0,
    });
    expect(calls).toBe(1);
    expect((await gateRow())[0]).toMatchObject({ state: 'DORMANT', deactivatedAt: end });
    for (const id of [a.id, b.id]) {
      const was = before.tickets.find((t) => t.id === id)!;
      const now = await stored(id);
      expect(now.slaPausedAt).toBeNull();
      expect(now.slaPausedMs).toBe(90_000n);
      expect(now.resolutionDueAt).toEqual(new Date(was.resolutionDueAt!.getTime() + 90 * SECOND));
      expect(now.updatedAt).toEqual(was.updatedAt);
      expect(now.status).toBe('PENDING');
    }
  });
});

describe('two API instances with different clocks (documented limitation, exact error)', () => {
  it('credits the true pause plus (clock B − clock A): +7 s skew over a 60 s pause → 67 s', async () => {
    const ticket = await ticketIn({ status: 'PENDING' });
    const due = ticket.resolutionDueAt!;
    const tA = new Date();
    await gateService(fixed(tA)).activate(); // instance A's clock

    const tB = new Date(tA.getTime() + 60 * SECOND + 7 * SECOND); // B runs 7 s ahead
    const appB = buildIntegrationApp(appDb, {}, fixed(tB)).app;
    const clientB = await signIn(appB, org.email);
    await clientB.patch(`/api/v1/tickets/${ticket.number}`, { status: 'OPEN' }).expect(200);

    const row = await stored(ticket.id);
    expect(row.slaPausedAt).toBeNull();
    expect(row.slaPausedMs).toBe(67_000n);
    expect(row.resolutionDueAt).toEqual(new Date(due.getTime() + 67_000));
  });

  it('clamps to zero when B runs 30 s behind over a 10 s pause: no credit, due date unchanged', async () => {
    const ticket = await ticketIn({ status: 'PENDING' });
    const due = ticket.resolutionDueAt!;
    const tA = new Date();
    await gateService(fixed(tA)).activate();

    const tB = new Date(tA.getTime() + 10 * SECOND - 30 * SECOND);
    const appB = buildIntegrationApp(appDb, {}, fixed(tB)).app;
    const clientB = await signIn(appB, org.email);
    await clientB.patch(`/api/v1/tickets/${ticket.number}`, { status: 'OPEN' }).expect(200);

    const row = await stored(ticket.id);
    expect(row.slaPausedMs).toBe(0n);
    expect(row.resolutionDueAt).toEqual(due);
  });
});

describe('the M8 CHECK against old-style (A0) writes after activation', () => {
  it('rejects moving a stamped ticket out of PENDING without ending its pause; the row is unchanged', async () => {
    const ticket = await ticketIn({ status: 'PENDING' });
    await gateService(fixed(new Date())).activate();
    const before = await stored(ticket.id);

    await expect(
      db.$executeRaw`UPDATE "Ticket" SET "status" = 'OPEN' WHERE "id" = ${ticket.id}::uuid`,
    ).rejects.toThrow(/Ticket_sla_pause_check/);
    expect(await stored(ticket.id)).toEqual(before);
  });

  it('lets an A0 write enter PENDING unstamped (limitation 4), which the invariant check reports', async () => {
    const ticket = await ticketIn({ status: 'OPEN' });
    const gate = gateService(fixed(new Date()));
    await gate.activate();

    await db.$executeRaw`UPDATE "Ticket" SET "status" = 'PENDING' WHERE "id" = ${ticket.id}::uuid`;
    expect((await stored(ticket.id)).slaPausedAt).toBeNull();
    expect(await gate.checkInvariants()).toEqual(['active_with_unstamped_pending']);
    // And activation refuses to run over it rather than invent a pause start.
    expect(await gate.activate()).toEqual({
      kind: 'refused',
      violations: ['active_with_unstamped_pending'],
    });
    await deleteOwnTickets();
  });
});

describe('lock order between ticket writes and the gate', () => {
  it('a writer holding the row lock commits under DORMANT rules; activation then stamps its ticket', async () => {
    const ticket = await ticketIn({ status: 'OPEN' });
    const T = new Date();
    let settled = false;
    // The activation is chained here, at the test's top level, so it runs outside the
    // writer's tenant context (which may not switch to a system operation, Phase 3 M2.5);
    // the writer only releases it while holding its row lock.
    let release!: () => void;
    const activation = new Promise<void>((resolve) => (release = resolve)).then(() =>
      gateService(fixed(T))
        .activate()
        .finally(() => {
          settled = true;
        }),
    );

    // In the tenant context requireTenant gives the writer's request.
    await inTenantOf(org, () =>
      createTicketsRepository(appDb).write(org.organizationId, async (scope) => {
        const locked = await scope.lockTicket(ticket.number);
        expect(await scope.slaPauseGate()).toEqual({ state: 'DORMANT', contractVersion: 1 });
        release();
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(settled).toBe(false); // waiting for this transaction's row lock
        await scope.updateTicket(locked!.id, { status: 'PENDING', updatedAt: new Date() });
        return ticket.number;
      }),
    );

    expect(await activation).toMatchObject({ kind: 'activated', stampedTickets: 1 });
    expect((await stored(ticket.id)).slaPausedAt).toEqual(T);
  });

  it('a writer arriving during activation waits, then stamps with its own clock under ACTIVE', async () => {
    const ticket = await ticketIn({ status: 'OPEN' });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inside!: () => void;
    const activationHoldsLocks = new Promise<void>((resolve) => {
      inside = resolve;
    });
    const paused = wrapped((scope) => ({
      ...scope,
      async stampPendingTickets(at) {
        inside();
        await held;
        return scope.stampPendingTickets(at);
      },
    }));
    const activation = gateService(fixed(new Date()), paused).activate();
    await activationHoldsLocks;

    const W = new Date(Date.now() + 5 * SECOND);
    const appW = buildIntegrationApp(appDb, {}, fixed(W)).app;
    const writer = await signIn(appW, org.email);
    let written = false;
    const write = writer
      .patch(`/api/v1/tickets/${ticket.number}`, { status: 'PENDING' })
      .then((res) => {
        written = true;
        return res;
      });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(written).toBe(false); // blocked behind the EXCLUSIVE table lock

    release();
    expect(((await activation) as { kind: string }).kind).toBe('activated');
    expect((await write).status).toBe(200);
    expect((await stored(ticket.id)).slaPausedAt).toEqual(W);
  });

  it('activation and deactivation running at once serialize without deadlock', async () => {
    await ticketIn({ status: 'PENDING' });
    const gate = gateService(fixed(new Date()));
    await gate.activate();

    const outcomes = await Promise.all([gate.deactivate(), gate.activate(), gate.deactivate()]);
    for (const outcome of outcomes)
      expect(['activated', 'deactivated', 'noop']).toContain(outcome.kind);
    expect(await gate.checkInvariants()).toEqual([]);
  });
});

describe('the breach sweep across activation', () => {
  it('a candidate picked before activation and locked after it gets the right breach at the run’s now', async () => {
    // A past window, so no other ticket in the database is overdue at the sweep's clock.
    const start = Date.UTC(1999, 0, 1);
    const at = (minutes: number) => new Date(start + minutes * MINUTE);
    const overdue = await ticketIn({
      status: 'PENDING',
      createdAt: at(0),
      resolutionDueAt: at(60),
    });
    const notYet = await ticketIn({
      status: 'PENDING',
      createdAt: at(0),
      resolutionDueAt: at(600),
    });
    const sweepNow = at(120);
    const activationAt = at(180); // later than the sweep's (stale) now

    const inner = createSlaSweepRepository(appDb);
    let activated = false;
    // The activation is chained here, at the test's top level, so it runs outside the sweep's
    // database contexts (a ticket's tenant context may not switch to a system operation,
    // Phase 3 M2.5); the sweep only releases it and waits for it to commit.
    let release!: () => void;
    const activation = new Promise<void>((resolve) => (release = resolve)).then(() =>
      gateService(fixed(activationAt)).activate(),
    );
    const sweep = createSlaSweepService({
      repository: {
        ...inner,
        // Activation commits between the candidate search and the row lock.
        async withLockedTicket(candidate, fn) {
          if (!activated) {
            activated = true;
            release();
            expect((await activation).kind).toBe('activated');
          }
          return inner.withLockedTicket(candidate, fn);
        },
      },
      clock: fixed(sweepNow),
      logger: silent,
      batchSize: 100,
    });
    await sweep.sweep();

    const breached = await stored(overdue.id);
    expect(breached.slaPausedAt).toEqual(activationAt);
    expect(breached.resolutionBreachedAt).toEqual(sweepNow); // overdue before the pause began
    const untouched = await stored(notYet.id);
    expect(untouched.resolutionBreachedAt).toBeNull();
    expect(untouched.slaPausedAt).toEqual(activationAt);
  });
});
