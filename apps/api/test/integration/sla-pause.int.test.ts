import type { Database } from '@pulsedesk/db';
import { ticketDetailResponseSchema } from '@pulsedesk/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '../../src/lib/logger.ts';
import { createSlaSweepRepository } from '../../src/modules/sla/sla-sweep.repository.ts';
import { createSlaSweepService } from '../../src/modules/sla/sla-sweep.service.ts';
import {
  type AppDatabase,
  buildIntegrationApp,
  cleanupTestData,
  createAppTestDb,
  createFixtureTestDb,
  type FixtureDatabase,
  type RegisteredOwner,
  registerOwner,
} from './helpers.ts';

// M8: the resolution SLA pauses while a ticket is PENDING. Against real PostgreSQL: the
// write paths persist the pause columns through the API, the CHECK constraint holds them
// consistent, a concurrent resume counts a pause once, and the breach sweep never breaches
// a paused resolution clock.
//
// Requires the M8 migration (20261110000000_sla_pause_while_pending) in the test database,
// and the M9 pause gate ACTIVE (global-setup.ts activates it after the reset).
//
// API writes use the real clock, so those tests start a pause "some minutes ago" by writing
// slaPausedAt directly. Sweep tests use a past time window per test, as in
// sla-sweep.int.test.ts, so no other ticket can be overdue at their clock.

const MINUTE = 60_000;
const silent = createLogger({ level: 'silent', version: 'test' });

let db: FixtureDatabase;
let appDb: AppDatabase;
let app: ReturnType<typeof buildIntegrationApp>['app'];
let org: RegisteredOwner & { customerId: string; policyId: string };
let nextNumber = 60_000;
let windowIndex = 0;

/** A fresh window: midnight UTC on 1 January of a year that moves back with every call. */
function nextWindow(): (minutes: number) => Date {
  const start = Date.UTC(2005 - windowIndex++, 0, 1);
  return (minutes) => new Date(start + minutes * MINUTE);
}

function sweeper(now: Date) {
  return createSlaSweepService({
    repository: createSlaSweepRepository(appDb),
    clock: { now: () => now },
    logger: silent,
    batchSize: 100,
  });
}

type TicketSetup = {
  createdAt: Date;
  firstResponseDueAt: Date | null;
  resolutionDueAt: Date | null;
  status?: 'OPEN' | 'PENDING' | 'ON_HOLD';
  firstRespondedAt?: Date | null;
  slaPausedAt?: Date | null;
  slaPausedMs?: number;
};

async function ticketIn(setup: TicketSetup) {
  return db.ticket.create({
    data: {
      organizationId: org.organizationId,
      number: nextNumber++,
      subject: 'SLA pause',
      customerId: org.customerId,
      slaPolicyId: org.policyId,
      status: setup.status ?? 'OPEN',
      priority: 'NORMAL',
      createdAt: setup.createdAt,
      updatedAt: setup.createdAt,
      firstResponseDueAt: setup.firstResponseDueAt,
      resolutionDueAt: setup.resolutionDueAt,
      firstRespondedAt: setup.firstRespondedAt ?? null,
      slaPausedAt: setup.slaPausedAt ?? null,
      slaPausedMs: BigInt(setup.slaPausedMs ?? 0),
    },
  });
}

function stored(id: string) {
  return db.ticket.findUniqueOrThrow({
    where: { organizationId_id: { organizationId: org.organizationId, id } },
  });
}

function patchTicket(number: number, body: object) {
  return org.client.patch(`/api/v1/tickets/${number}`, body);
}

function breachEvents(ticketId: string) {
  return db.ticketEvent.findMany({
    where: {
      organizationId: org.organizationId,
      ticketId,
      type: { in: ['SLA_FIRST_RESPONSE_BREACHED', 'SLA_RESOLUTION_BREACHED'] },
    },
    orderBy: { type: 'asc' },
  });
}

/** A ticket created `minutesAgo` before the real clock, running, with an 8 h resolution. */
async function recentTicket(minutesAgo: number, extra: Partial<TicketSetup> = {}) {
  const created = new Date(Date.now() - minutesAgo * MINUTE);
  return ticketIn({
    createdAt: created,
    firstResponseDueAt: new Date(created.getTime() + 60 * MINUTE),
    resolutionDueAt: new Date(created.getTime() + 480 * MINUTE),
    firstRespondedAt: new Date(created.getTime() + 5 * MINUTE),
    ...extra,
  });
}

beforeAll(async () => {
  db = createFixtureTestDb();
  appDb = createAppTestDb();
  app = buildIntegrationApp(appDb).app;
  const owner = await registerOwner(app, 'sla-pause');
  const customer = await db.customer.create({
    data: { organizationId: owner.organizationId, email: 'sla-pause@example.com' },
  });
  const policy = await db.slaPolicy.findFirstOrThrow({
    where: { organizationId: owner.organizationId, isDefault: true },
  });
  org = { ...owner, customerId: customer.id, policyId: policy.id };
}, 60_000);

afterAll(async () => {
  await cleanupTestData(db);
  await db.$disconnect();
  await appDb.$disconnect();
});

describe('SLA pause: status write paths', () => {
  it('entering PENDING starts a pause and reports a paused resolution', async () => {
    const ticket = await recentTicket(30);
    const before = Date.now();
    const res = await patchTicket(ticket.number, { status: 'PENDING' }).expect(200);
    const after = Date.now();

    const row = await stored(ticket.id);
    expect(row.status).toBe('PENDING');
    expect(row.slaPausedAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(row.slaPausedAt!.getTime()).toBeLessThanOrEqual(after + 1000);
    expect(row.slaPausedMs).toBe(0n);
    expect(row.resolutionDueAt).toEqual(ticket.resolutionDueAt); // no shift until resume

    const { ticket: body } = ticketDetailResponseSchema.parse(res.body);
    expect(body.slaPausedAt).toBe(row.slaPausedAt!.toISOString());
    expect(body.sla.resolution).toBe('paused');
    expect(JSON.stringify(res.body)).not.toContain('slaPausedMs');
  });

  it.each(['OPEN', 'ON_HOLD', 'SOLVED'] as const)(
    'leaving PENDING for %s banks the pause and shifts the due date by it',
    async (to) => {
      const pausedAt = new Date(Date.now() - 45 * MINUTE);
      const ticket = await recentTicket(60, { status: 'PENDING', slaPausedAt: pausedAt });

      await patchTicket(ticket.number, { status: to }).expect(200);
      const row = await stored(ticket.id);
      expect(row.status).toBe(to);
      expect(row.slaPausedAt).toBeNull();
      const pausedMs = Number(row.slaPausedMs);
      expect(pausedMs).toBeGreaterThanOrEqual(45 * MINUTE);
      expect(pausedMs).toBeLessThan(47 * MINUTE);
      // Solving ends the pause first too, so the solve is judged against the shifted due date.
      if (to === 'SOLVED') expect(row.solvedAt).not.toBeNull();
      expect(row.resolutionDueAt!.getTime()).toBe(ticket.resolutionDueAt!.getTime() + pausedMs);
    },
  );

  it('repeated pauses accumulate without double counting', async () => {
    const ticket = await recentTicket(120, {
      status: 'PENDING',
      slaPausedAt: new Date(Date.now() - 20 * MINUTE),
      slaPausedMs: 30 * MINUTE,
    });
    await patchTicket(ticket.number, { status: 'OPEN' }).expect(200);
    const first = await stored(ticket.id);
    const total = Number(first.slaPausedMs);
    expect(total).toBeGreaterThanOrEqual(50 * MINUTE);
    expect(total).toBeLessThan(52 * MINUTE);

    // A no-op status write and a second OPEN change nothing.
    await patchTicket(ticket.number, { status: 'OPEN' }).expect(200);
    const again = await stored(ticket.id);
    expect(again.slaPausedMs).toBe(first.slaPausedMs);
    expect(again.resolutionDueAt).toEqual(first.resolutionDueAt);

    // Pause and resume again: the new pause adds on top.
    await patchTicket(ticket.number, { status: 'PENDING' }).expect(200);
    expect((await stored(ticket.id)).slaPausedAt).not.toBeNull();
    await patchTicket(ticket.number, { status: 'OPEN' }).expect(200);
    const last = await stored(ticket.id);
    expect(last.slaPausedAt).toBeNull();
    expect(Number(last.slaPausedMs)).toBeGreaterThanOrEqual(total);
  });

  it('concurrent resumes count the pause exactly once', async () => {
    const ticket = await recentTicket(90, {
      status: 'PENDING',
      slaPausedAt: new Date(Date.now() - 40 * MINUTE),
    });
    const results = await Promise.all(
      [1, 2, 3].map(() => patchTicket(ticket.number, { status: 'OPEN' })),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);

    const row = await stored(ticket.id);
    expect(row.slaPausedAt).toBeNull();
    const pausedMs = Number(row.slaPausedMs);
    expect(pausedMs).toBeGreaterThanOrEqual(40 * MINUTE);
    expect(pausedMs).toBeLessThan(42 * MINUTE);
    expect(row.resolutionDueAt!.getTime()).toBe(ticket.resolutionDueAt!.getTime() + pausedMs);
  });

  it('a priority change during a pause keeps the banked pause and the open pause', async () => {
    const ticket = await recentTicket(60, {
      status: 'PENDING',
      slaPausedAt: new Date(Date.now() - 30 * MINUTE),
      slaPausedMs: 15 * MINUTE,
    });
    await patchTicket(ticket.number, { priority: 'LOW' }).expect(200);
    const row = await stored(ticket.id);
    expect(row.priority).toBe('LOW');
    expect(row.status).toBe('PENDING');
    expect(row.slaPausedAt).toEqual(ticket.slaPausedAt); // still paused, same start
    expect(row.slaPausedMs).toBe(BigInt(15 * MINUTE)); // nothing banked yet

    const low = await db.slaTarget.findFirstOrThrow({
      where: { organizationId: org.organizationId, slaPolicyId: org.policyId, priority: 'LOW' },
    });
    // New target from creation, plus only the banked pause; the open one shifts on resume.
    expect(row.resolutionDueAt!.getTime()).toBe(
      ticket.createdAt.getTime() + low.resolutionMinutes * MINUTE + 15 * MINUTE,
    );
  });
});

describe('SLA pause: the CHECK constraint', () => {
  // Pinned to this constraint: SQLSTATE 23514 (check_violation) naming Ticket_sla_pause_check.
  // Prisma 7's pg adapter surfaces it as P2039 "Database error. Code: `23514`. Message: `new
  // row for relation "Ticket" violates check constraint "Ticket_sla_pause_check"`". A bare
  // "check constraint" match would also accept Ticket_number_check or any other violation.
  async function expectPauseCheckViolation(write: Promise<unknown>) {
    const error: unknown = await write.then(
      () => expect.fail('expected the write to be rejected'),
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    const { message } = error as Error;
    expect(message).toContain('`23514`');
    expect(message).toContain('violates check constraint "Ticket_sla_pause_check"');
  }

  function update(id: string, data: Parameters<Database['ticket']['update']>[0]['data']) {
    return db.ticket.update({
      where: { organizationId_id: { organizationId: org.organizationId, id } },
      data,
    });
  }

  it('rejects a pause start on a ticket that is not PENDING', async () => {
    const ticket = await recentTicket(10);
    await expectPauseCheckViolation(update(ticket.id, { slaPausedAt: new Date() }));
    expect((await stored(ticket.id)).slaPausedAt).toBeNull();
  });

  it('rejects a negative pause total', async () => {
    const ticket = await recentTicket(10);
    await expectPauseCheckViolation(update(ticket.id, { slaPausedMs: -1n }));
    expect((await stored(ticket.id)).slaPausedMs).toBe(0n);
  });

  it('rejects leaving PENDING without ending the pause', async () => {
    const ticket = await recentTicket(10, { status: 'PENDING', slaPausedAt: new Date() });
    await expectPauseCheckViolation(update(ticket.id, { status: 'OPEN' }));
    expect((await stored(ticket.id)).status).toBe('PENDING');
  });

  it('accepts the same columns when they are consistent', async () => {
    // Control: the rejections above come from the rule, not from the update shape itself.
    const ticket = await recentTicket(10);
    const pausedAt = new Date();
    await update(ticket.id, { status: 'PENDING', slaPausedAt: pausedAt, slaPausedMs: 0n });
    await update(ticket.id, { status: 'OPEN', slaPausedAt: null, slaPausedMs: 5n });
    const row = await stored(ticket.id);
    expect(row.status).toBe('OPEN');
    expect(row.slaPausedAt).toBeNull();
    expect(row.slaPausedMs).toBe(5n);
  });
});

describe('SLA pause: the breach sweep', () => {
  it('never breaches a resolution paused before its due date', async () => {
    const t = nextWindow();
    const ticket = await ticketIn({
      createdAt: t(0),
      firstResponseDueAt: t(60),
      resolutionDueAt: t(480),
      firstRespondedAt: t(5),
      status: 'PENDING',
      slaPausedAt: t(300),
    });
    await sweeper(t(10_000)).sweep();

    const row = await stored(ticket.id);
    expect(row.resolutionBreachedAt).toBeNull();
    expect(await breachEvents(ticket.id)).toEqual([]);
    // The sweep never touches the pause.
    expect(row.slaPausedAt).toEqual(t(300));
    expect(row.slaPausedMs).toBe(0n);
  });

  it('records a resolution that was already overdue when the pause began', async () => {
    const t = nextWindow();
    const ticket = await ticketIn({
      createdAt: t(0),
      firstResponseDueAt: t(60),
      resolutionDueAt: t(480),
      firstRespondedAt: t(5),
      status: 'PENDING',
      slaPausedAt: t(600),
    });
    await sweeper(t(700)).sweep();

    const row = await stored(ticket.id);
    expect(row.resolutionBreachedAt).toEqual(t(700));
    expect((await breachEvents(ticket.id)).map((e) => e.type)).toEqual(['SLA_RESOLUTION_BREACHED']);
    expect(row.slaPausedAt).toEqual(t(600));
  });

  it('keeps the first response clock running while PENDING', async () => {
    const t = nextWindow();
    const ticket = await ticketIn({
      createdAt: t(0),
      firstResponseDueAt: t(60),
      resolutionDueAt: t(480),
      status: 'PENDING',
      slaPausedAt: t(10),
    });
    await sweeper(t(120)).sweep();

    const row = await stored(ticket.id);
    expect(row.firstResponseBreachedAt).toEqual(t(120));
    expect(row.resolutionBreachedAt).toBeNull();
    expect((await breachEvents(ticket.id)).map((e) => e.type)).toEqual([
      'SLA_FIRST_RESPONSE_BREACHED',
    ]);
  });
});
