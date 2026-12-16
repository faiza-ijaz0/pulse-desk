import { randomBytes, randomUUID } from 'node:crypto';
import {
  createPrismaClient,
  currentDbContext,
  dbContext,
  DbContextViolationError,
  runWithDbContext,
  type Database,
  type DbContext,
  type TransactionClient,
} from '@pulsedesk/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Clock } from '../../src/lib/clock.ts';
import { databaseIsolationOptions } from '../../src/lib/database-isolation.ts';
import { createJobRunner, jobTiming } from '../../src/lib/jobs/job-runner.ts';
import { createJobRepository } from '../../src/lib/jobs/job.repository.ts';
import { createLogger } from '../../src/lib/logger.ts';
import {
  createAutoCloseRepository,
  type AutoCloseRepository,
} from '../../src/modules/auto-close/auto-close.repository.ts';
import { createAutoCloseService } from '../../src/modules/auto-close/auto-close.service.ts';
import { createSessionCleanupRepository } from '../../src/modules/session-cleanup/session-cleanup.repository.ts';
import { createSessionCleanupService } from '../../src/modules/session-cleanup/session-cleanup.service.ts';
import {
  createSlaPauseGateRepository,
  type GateLockOptions,
  type SlaPauseGateRepository,
} from '../../src/modules/sla/sla-pause-gate.repository.ts';
import { createSlaPauseGateService } from '../../src/modules/sla/sla-pause-gate.service.ts';
import {
  createSlaSweepRepository,
  type SlaSweepRepository,
} from '../../src/modules/sla/sla-sweep.repository.ts';
import { createSlaSweepService } from '../../src/modules/sla/sla-sweep.service.ts';
import { captureLogs, testEnv } from '../helpers.ts';
import {
  buildIntegrationApp,
  cleanupTestData,
  createAppTestDb,
  createFixtureTestDb,
  registerOwner,
  testDatabaseUrl,
  type AppDatabase,
  type FixtureDatabase,
  type RegisteredOwner,
} from './helpers.ts';

/**
 * Background work on a context-applying, enforcing client (Phase 3, M2.5 verification).
 *
 * Every background client here is built the way production would build it with
 * DB_TENANT_CONTEXT=on and DB_CONTEXT_VIOLATIONS=enforce (databaseIsolationOptions over a test
 * env; the process environment is not touched), connected as the restricted runtime role.
 * Under enforcement a query in the wrong context throws DbContextViolationError, so a run with
 * no failures and no warnings is a run with zero violations. What PostgreSQL itself saw is
 * read with current_setting: as the first statement of every transaction (an observing
 * wrapper, as in transaction-sites.int.test.ts) and by standalone probes.
 *
 * Only tenant and user contexts set anything: a system context leaves app.org_id and
 * app.user_id empty, and its operation label is never sent to PostgreSQL. With no policies
 * yet (M2.6 adds shadow ones), refusals come from the client; row-level denial waits for M3.
 *
 * A separate fixture client (the owner, no context) makes and removes the fixtures; the
 * registrations go through an app on the enforcing application client (createAppTestDb).
 *
 * Waiting for M3 SECURITY DEFINER functions (these run here as system operations, which grant
 * no rows once policies apply): the cross-organization discovery queries of the SLA sweep and
 * auto-close (with auto-close's join to Organization), and the pause gate's LOCK TABLE
 * "Ticket", its counts across organizations and its stamping and ending of pauses (D5).
 * Session cleanup and the job tables hold no tenant data.
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

type State = {
  iso: string;
  ro: string;
  stmt: string;
  lock: string;
  idle: string;
  org: string;
  user: string;
};

const STATE_SQL = `
  SELECT current_setting('transaction_isolation') AS iso,
         current_setting('transaction_read_only') AS ro,
         current_setting('statement_timeout') AS stmt,
         current_setting('lock_timeout') AS lock,
         current_setting('idle_in_transaction_session_timeout') AS idle,
         coalesce(current_setting('app.org_id', true), '') AS org,
         coalesce(current_setting('app.user_id', true), '') AS "user"`;

const readState = async (db: Pick<TransactionClient, '$queryRawUnsafe'>) =>
  (await db.$queryRawUnsafe<State[]>(STATE_SQL))[0]!;

/** The context, as the client sees it: "system:<operation>", "tenant:<org>", "user", "none". */
function contextName(context: DbContext = currentDbContext()): string {
  if (context.kind === 'system') return `system:${context.operation}`;
  if (context.kind === 'tenant') return `tenant:${context.organizationId}`;
  return context.kind;
}

let plain: FixtureDatabase;
let appDb: AppDatabase;
let app: ReturnType<typeof buildIntegrationApp>['app'];
const enforcingClients: Database[] = [];
let warnings: Record<string, unknown>[];

/** A client built as production would build it with context application and enforcement on. */
function enforcingClient(maxConnections: number): Database {
  const logs = captureLogs();
  warnings = logs.lines;
  const logger = createLogger({ level: 'info', version: 'test', destination: logs.stream });
  const env = testEnv({
    DATABASE_URL: testDatabaseUrl(),
    DB_TENANT_CONTEXT: 'on',
    DB_CONTEXT_VIOLATIONS: 'enforce',
  });
  const isolation = databaseIsolationOptions(env, logger);
  expect(isolation.dbContext).toMatchObject({ apply: 'on', violations: 'enforce' });
  const db = createPrismaClient({
    connectionString: testDatabaseUrl(),
    maxConnections,
    ...isolation,
  });
  enforcingClients.push(db);
  return db;
}

/**
 * `db`, with every interactive transaction observed: its first statement reads what the
 * repository's own first query will see. `failFirst`: the first transaction fails with a
 * serialization failure (40001), as a concurrent writer would make it.
 */
function observed(db: Database, failFirst = false) {
  const states: State[] = [];
  const wrapped = new Proxy(db, {
    get(target, property) {
      if (property !== '$transaction') {
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      }
      return (fn: (tx: TransactionClient) => Promise<unknown>, opts?: unknown) => {
        const route = target.$transaction as unknown as (
          fn: (tx: TransactionClient) => Promise<unknown>,
          opts?: unknown,
        ) => Promise<unknown>;
        return route.call(
          target,
          async (tx: TransactionClient) => {
            states.push(await readState(tx));
            if (failFirst && states.length === 1) {
              await tx.$executeRawUnsafe(
                `DO $$ BEGIN RAISE EXCEPTION 'retry me' USING ERRCODE = 'serialization_failure'; END $$`,
              );
            }
            return fn(tx);
          },
          opts,
        );
      };
    },
  });
  return { db: wrapped, states };
}

/** What a standalone statement sees on `db`, in the caller's context. */
const pgSees = (db: Database) => readState(db);

/** What the pooled connection carries, read as a system operation (which sets nothing). */
const connectionCarries = (db: Database) =>
  runWithDbContext(dbContext.system('health'), () => pgSees(db));

const EMPTY = { org: '', user: '' };

type Org = RegisteredOwner & { customerId: string };
let orgA: Org;
let orgB: Org;
let nextNumber = 80_000;
let windowIndex = 0;

/**
 * Discovery reads every organization. Like the sweep and auto-close suites, each test works in
 * its own window in the past, earlier than any other suite's and than this file's previous
 * test: nothing else is due at its clock, and nothing it leaves is due before a later one.
 */
function nextWindow(): (minutes: number) => Date {
  const start = Date.UTC(1985 - windowIndex++, 0, 1);
  return (minutes) => new Date(start + minutes * MINUTE);
}

const fixed = (at: Date): Clock => ({ now: () => at });

async function withCustomer(owner: RegisteredOwner): Promise<Org> {
  const customer = await plain.customer.create({
    data: { organizationId: owner.organizationId, email: `bg-ctx-${nextNumber}@example.com` },
  });
  return { ...owner, customerId: customer.id };
}

/** An OPEN ticket whose resolution target (minute `dueMinute`) is overdue at minute 120. */
function overdueTicket(org: Org, at: (minutes: number) => Date, dueMinute = 60) {
  return plain.ticket.create({
    data: {
      organizationId: org.organizationId,
      number: nextNumber++,
      subject: 'Background context',
      customerId: org.customerId,
      status: 'OPEN',
      priority: 'NORMAL',
      createdAt: at(0),
      updatedAt: at(0),
      firstResponseDueAt: null,
      firstRespondedAt: at(1),
      resolutionDueAt: at(dueMinute),
    },
  });
}

/** A SOLVED ticket, due for auto-close (60 minutes) at the window's minute 120. */
function solvedTicket(org: Org, at: (minutes: number) => Date, solvedAtMinute = 0) {
  return plain.ticket.create({
    data: {
      organizationId: org.organizationId,
      number: nextNumber++,
      subject: 'Background context',
      customerId: org.customerId,
      status: 'SOLVED',
      solvedAt: at(solvedAtMinute),
      createdAt: at(solvedAtMinute - 10),
      updatedAt: at(solvedAtMinute),
    },
  });
}

function stored(org: Org, id: string) {
  return plain.ticket.findUniqueOrThrow({
    where: { organizationId_id: { organizationId: org.organizationId, id } },
  });
}

function eventsOf(org: Org, ticketId: string) {
  return plain.ticketEvent.findMany({ where: { organizationId: org.organizationId, ticketId } });
}

const WARNING_LEVELS: ReadonlySet<string> = new Set(['warn', 'error', 'fatal']);

/** A logger whose warnings ("could not process a ticket", ...) the test can read. */
function serviceLogger() {
  const logs = captureLogs();
  return {
    logger: createLogger({ level: 'info', version: 'test', destination: logs.stream }),
    // The project's logger writes the level as its label (logger.ts), not pino's number.
    warned: () => logs.lines.filter((l) => WARNING_LEVELS.has(l.level as string)),
  };
}

beforeAll(async () => {
  plain = createFixtureTestDb();
  appDb = createAppTestDb();
  app = buildIntegrationApp(appDb).app;
  orgA = await withCustomer(await registerOwner(app, 'bg-ctx-a'));
  orgB = await withCustomer(await registerOwner(app, 'bg-ctx-b'));
  for (const org of [orgA, orgB]) {
    await plain.organization.update({
      where: { id: org.organizationId },
      data: { autoCloseEnabled: true, autoCloseAfterMinutes: 60 },
    });
  }
}, 60_000);

afterAll(async () => {
  await cleanupTestData(plain);
  // Leave the global gate ACTIVE, as global setup and the gate suite do.
  const outcome = await createSlaPauseGateService({
    repository: createSlaPauseGateRepository(appDb),
    clock: fixed(new Date()),
    logger: createLogger({ level: 'silent', version: 'test' }),
  }).activate();
  expect(['activated', 'noop']).toContain(outcome.kind);
  await Promise.all([
    plain.$disconnect(),
    appDb.$disconnect(),
    ...enforcingClients.map((db) => db.$disconnect()),
  ]);
});

describe('SLA sweep on an enforcing client', () => {
  it('discovery as a system operation; each ticket in its own organization; nothing carried over', async () => {
    const at = nextWindow();
    // Distinct due dates: the candidates come in due-date order (then by ID).
    const a1 = await overdueTicket(orgA, at, 60);
    const b1 = await overdueTicket(orgB, at, 61);
    const a2 = await overdueTicket(orgA, at, 62);

    const raw = enforcingClient(1); // one connection: a leak would show on the next statement
    const { db, states } = observed(raw);
    const inner = createSlaSweepRepository(db);
    const discovery: { context: string; pg: State }[] = [];
    const perTicket: { ticket: string; context: string }[] = [];
    const repository: SlaSweepRepository = {
      async findCandidates(...args) {
        discovery.push({ context: contextName(), pg: await pgSees(db) });
        return inner.findCandidates(...args);
      },
      withLockedTicket(candidate, fn) {
        perTicket.push({ ticket: candidate.id, context: contextName() });
        return inner.withLockedTicket(candidate, fn);
      },
    };
    const { logger, warned } = serviceLogger();
    const result = await createSlaSweepService({
      repository,
      clock: fixed(at(120)),
      logger,
      batchSize: 100,
    }).sweep();

    expect(result).toMatchObject({ checked: 3, failed: 0, skipped: 0 });
    expect(result.recorded.resolution).toBe(3);
    expect(warned()).toEqual([]);
    expect(warnings).toEqual([]);
    // Both targets' discovery (first response, then resolution): the system operation, and
    // PostgreSQL sees no organization. The connection after the run is checked below.
    expect(discovery.map((d) => d.context)).toEqual([
      'system:sla-sweep-discovery',
      'system:sla-sweep-discovery',
    ]);
    for (const d of discovery) expect(d.pg).toMatchObject(EMPTY);
    // Each ticket: its own organization, in candidate order, set by PostgreSQL per transaction.
    const ids = [a1.id, b1.id, a2.id];
    const orgs = [orgA, orgB, orgA].map((o) => o.organizationId);
    expect(perTicket).toEqual(ids.map((ticket, i) => ({ ticket, context: `tenant:${orgs[i]}` })));
    expect(states.map((s) => s.org)).toEqual(orgs);
    for (const s of states) expect(s).toMatchObject({ iso: 'read committed', user: '' });
    for (const [org, t] of [
      [orgA, a1],
      [orgB, b1],
      [orgA, a2],
    ] as const) {
      expect((await stored(org, t.id)).resolutionBreachedAt).toEqual(at(120));
    }
    expect(await connectionCarries(raw)).toMatchObject(EMPTY);
    expect(currentDbContext().kind).toBe('none');
  });

  it('concurrent sweep, auto-close and session cleanup: each statement in its own context, none left behind', async () => {
    const at = nextWindow();
    const overdueA = await overdueTicket(orgA, at);
    const overdueB = await overdueTicket(orgB, at);
    const solvedA = await solvedTicket(orgA, at);
    const solvedB = await solvedTicket(orgB, at);

    const raw = enforcingClient(2);
    const { db, states } = observed(raw);
    const lockedIn: string[] = [];
    const tracked = <R extends SlaSweepRepository | AutoCloseRepository>(inner: R): R => ({
      ...inner,
      withLockedTicket(candidate: { id: string; organizationId: string }, fn: never) {
        expect(contextName()).toBe(`tenant:${candidate.organizationId}`);
        lockedIn.push(candidate.organizationId);
        return (inner.withLockedTicket as (c: unknown, f: unknown) => unknown)(candidate, fn);
      },
    });
    const cleanupSaw: State[] = [];
    const sessions = createSessionCleanupRepository(db);
    const { logger, warned } = serviceLogger();

    const [swept, closed, cleaned] = await Promise.all([
      createSlaSweepService({
        repository: tracked(createSlaSweepRepository(db)),
        clock: fixed(at(120)),
        logger,
        batchSize: 100,
      }).sweep(),
      createAutoCloseService({
        repository: tracked(createAutoCloseRepository(db)),
        clock: fixed(at(120)),
        logger,
        batchSize: 100,
      }).sweep(),
      createSessionCleanupService({
        repository: {
          async deleteEndedBatch(...args) {
            expect(contextName()).toBe('system:session-cleanup');
            cleanupSaw.push(await pgSees(db));
            return sessions.deleteEndedBatch(...args);
          },
        },
        clock: fixed(new Date()),
        retentionDays: 30,
        idleTimeoutMinutes: 720,
        batchSize: 1_000,
      }).cleanup({ shouldStop: () => false }),
    ]);

    expect(swept).toMatchObject({ checked: 2, failed: 0 });
    expect(closed).toMatchObject({ checked: 2, closed: 2, failed: 0 });
    expect(cleaned.stopped).toBe(false);
    expect(warned()).toEqual([]);
    expect(warnings).toEqual([]);
    const both = [orgA.organizationId, orgB.organizationId].sort();
    expect([...lockedIn].sort()).toEqual([...both, ...both].sort());
    // Every ticket transaction saw exactly one organization, its own; four in all.
    expect(states.map((s) => s.org).sort()).toEqual([...both, ...both].sort());
    for (const s of cleanupSaw) expect(s).toMatchObject(EMPTY);
    expect((await stored(orgA, overdueA.id)).resolutionBreachedAt).toEqual(at(120));
    expect((await stored(orgB, overdueB.id)).resolutionBreachedAt).toEqual(at(120));
    expect((await stored(orgA, solvedA.id)).status).toBe('CLOSED');
    expect((await stored(orgB, solvedB.id)).status).toBe('CLOSED');
    // Both pooled connections, after it all.
    const after = await Promise.all([connectionCarries(raw), connectionCarries(raw)]);
    for (const s of after) expect(s).toMatchObject(EMPTY);
  });

  it('a tampered candidate (organization A, ticket of B) runs in A and finds nothing: skipped, B untouched', async () => {
    const at = nextWindow();
    const own = await overdueTicket(orgA, at);
    const foreign = await overdueTicket(orgB, at);

    const { db, states } = observed(enforcingClient(1));
    const inner = createSlaSweepRepository(db);
    const repository: SlaSweepRepository = {
      ...inner,
      async findCandidates(...args) {
        const found = await inner.findCandidates(...args);
        return found.map((c) =>
          c.id === foreign.id ? { ...c, organizationId: orgA.organizationId } : c,
        );
      },
    };
    const { logger, warned } = serviceLogger();
    const result = await createSlaSweepService({
      repository,
      clock: fixed(at(120)),
      logger,
      batchSize: 100,
    }).sweep();

    expect(result).toMatchObject({ checked: 2, skipped: 1, failed: 0 });
    expect(result.recorded.resolution).toBe(1);
    expect(warned()).toEqual([]);
    expect(states.map((s) => s.org)).toEqual([orgA.organizationId, orgA.organizationId]);
    expect((await stored(orgA, own.id)).resolutionBreachedAt).toEqual(at(120));
    const untouched = await stored(orgB, foreign.id);
    expect(untouched.resolutionBreachedAt).toBeNull();
    expect(untouched.updatedAt).toEqual(foreign.updatedAt);
    expect(await eventsOf(orgB, foreign.id)).toEqual([]);
  });

  it('without its wrapper, discovery is refused: raw SQL needs a database context', async () => {
    const at = nextWindow();
    const repository = createSlaSweepRepository(enforcingClient(1));
    const failure = await repository
      .findCandidates('resolution', at(120), null, 1)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DbContextViolationError);
    expect((failure as DbContextViolationError).violation).toMatchObject({
      contextKind: 'none',
      reason: 'is raw SQL without a database context',
    });
  });

  it('a sweep started inside a tenant context is refused before any statement', async () => {
    const { db, states } = observed(enforcingClient(1));
    let discovered = false;
    const inner = createSlaSweepRepository(db);
    const sweep = createSlaSweepService({
      repository: {
        ...inner,
        findCandidates: (...args) => {
          discovered = true;
          return inner.findCandidates(...args);
        },
      },
      clock: fixed(new Date()),
      logger: createLogger({ level: 'silent', version: 'test' }),
      batchSize: 100,
    });
    await expect(
      runWithDbContext(dbContext.tenant(orgA.organizationId, null), () => sweep.sweep()),
    ).rejects.toThrow('A tenant context cannot switch to a system context.');
    expect(discovered).toBe(false);
    expect(states).toEqual([]);
  });
});

describe('auto-close on an enforcing client', () => {
  it('discovery as a system operation; settings, close and event in the ticket`s organization', async () => {
    const at = nextWindow();
    const a = await solvedTicket(orgA, at);
    const b = await solvedTicket(orgB, at, 1);

    const raw = enforcingClient(1);
    const { db, states } = observed(raw);
    const inner = createAutoCloseRepository(db);
    const discovery: { context: string; pg: State }[] = [];
    const { logger, warned } = serviceLogger();
    const result = await createAutoCloseService({
      repository: {
        ...inner,
        async findCandidates(...args) {
          discovery.push({ context: contextName(), pg: await pgSees(db) });
          return inner.findCandidates(...args);
        },
      },
      clock: fixed(at(120)),
      logger,
      batchSize: 100,
    }).sweep();

    expect(result).toMatchObject({ checked: 2, closed: 2, failed: 0, skipped: 0 });
    expect(warned()).toEqual([]);
    expect(warnings).toEqual([]);
    expect(discovery).toEqual([
      { context: 'system:auto-close-discovery', pg: expect.objectContaining(EMPTY) as unknown },
    ]);
    expect(states.map((s) => s.org)).toEqual([orgA.organizationId, orgB.organizationId]);
    for (const s of states) expect(s).toMatchObject({ iso: 'read committed', user: '' });
    for (const [org, t] of [
      [orgA, a],
      [orgB, b],
    ] as const) {
      expect((await stored(org, t.id)).status).toBe('CLOSED');
      expect(await eventsOf(org, t.id)).toHaveLength(1);
    }
    expect(await connectionCarries(raw)).toMatchObject(EMPTY);
  });

  it('a ticket that fails inside its transaction rolls back alone; the next sees only its own organization', async () => {
    const at = nextWindow();
    const failing = await solvedTicket(orgA, at);
    const next = await solvedTicket(orgB, at, 1);

    const raw = enforcingClient(1);
    const { db, states } = observed(raw);
    const inner = createAutoCloseRepository(db);
    const { logger, warned } = serviceLogger();
    const result = await createAutoCloseService({
      repository: {
        ...inner,
        withLockedTicket: (candidate, fn) =>
          inner.withLockedTicket(candidate, async (scope) => {
            const outcome = await fn(scope); // the close is written, in this transaction
            if (candidate.id === failing.id) throw new Error('injected failure after the close');
            return outcome;
          }),
      },
      clock: fixed(at(120)),
      logger,
      batchSize: 100,
    }).sweep();

    expect(result).toMatchObject({ checked: 2, closed: 1, failed: 1 });
    expect(warned()).toHaveLength(1); // the failing ticket, logged; no context violation
    expect(String((warned()[0]!.err as { message?: string }).message)).toContain(
      'injected failure',
    );
    expect(states.map((s) => s.org)).toEqual([orgA.organizationId, orgB.organizationId]);
    const rolledBack = await stored(orgA, failing.id);
    expect(rolledBack.status).toBe('SOLVED');
    expect(rolledBack.closedAt).toBeNull();
    expect(await eventsOf(orgA, failing.id)).toEqual([]);
    expect((await stored(orgB, next.id)).status).toBe('CLOSED');
    expect(await connectionCarries(raw)).toMatchObject(EMPTY);
  });

  it('a serialization failure is retried in the same organization, and the ticket closes once', async () => {
    const at = nextWindow();
    const ticket = await solvedTicket(orgB, at);

    const raw = enforcingClient(1);
    const { db, states } = observed(raw, true);
    const { logger, warned } = serviceLogger();
    const result = await createAutoCloseService({
      repository: createAutoCloseRepository(db),
      clock: fixed(at(120)),
      logger,
      batchSize: 100,
    }).sweep();

    expect(result).toMatchObject({ checked: 1, closed: 1, failed: 0 });
    expect(warned()).toEqual([]);
    expect(states).toHaveLength(2);
    for (const s of states) expect(s).toMatchObject({ org: orgB.organizationId, user: '' });
    expect((await stored(orgB, ticket.id)).status).toBe('CLOSED');
    expect(await eventsOf(orgB, ticket.id)).toHaveLength(1);
    expect(await connectionCarries(raw)).toMatchObject(EMPTY);
  });
});

describe('session cleanup on an enforcing client', () => {
  async function session(userId: string, lastSeenAt: Date, expiresAt: Date) {
    return plain.session.create({
      data: {
        userId,
        tokenHash: randomBytes(32).toString('hex'),
        createdAt: lastSeenAt,
        lastSeenAt,
        expiresAt,
      },
    });
  }

  it('deletes ended sessions as the system operation session-cleanup; live ones stay', async () => {
    const now = new Date();
    const long = new Date(now.getTime() - 400 * DAY);
    const ended = [
      await session(orgA.userId, long, new Date(long.getTime() + DAY)),
      await session(orgB.userId, long, new Date(long.getTime() + DAY)),
    ];
    const live = await session(orgA.userId, now, new Date(now.getTime() + DAY));

    const db = enforcingClient(1);
    const inner = createSessionCleanupRepository(db);
    const saw: { context: string; pg: State }[] = [];
    const result = await createSessionCleanupService({
      repository: {
        async deleteEndedBatch(...args) {
          saw.push({ context: contextName(), pg: await pgSees(db) });
          return inner.deleteEndedBatch(...args);
        },
      },
      clock: fixed(now),
      retentionDays: 30,
      idleTimeoutMinutes: 720,
      batchSize: 1_000,
    }).cleanup({ shouldStop: () => false });

    expect(result.deleted).toBeGreaterThanOrEqual(2);
    expect(warnings).toEqual([]);
    expect(saw.length).toBeGreaterThanOrEqual(1);
    for (const s of saw) {
      expect(s.context).toBe('system:session-cleanup');
      expect(s.pg).toMatchObject(EMPTY);
    }
    const left = await plain.session.findMany({
      where: { id: { in: [...ended.map((s) => s.id), live.id] } },
      select: { id: true },
    });
    expect(left).toEqual([{ id: live.id }]);
  });

  it('without its wrapper, the delete is refused before it runs', async () => {
    const long = new Date(Date.now() - 400 * DAY);
    const ended = await session(orgA.userId, long, new Date(long.getTime() + DAY));
    const failure = await createSessionCleanupRepository(enforcingClient(1))
      .deleteEndedBatch(
        { revokedBefore: new Date(), expiredBefore: new Date(), lastSeenBefore: new Date() },
        1_000,
      )
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DbContextViolationError);
    expect((failure as DbContextViolationError).violation.reason).toBe(
      'is raw SQL without a database context',
    );
    expect(await plain.session.count({ where: { id: ended.id } })).toBe(1);
    await plain.session.delete({ where: { id: ended.id } });
  });
});

describe('SLA pause gate on an enforcing client', () => {
  const OPTIONS: GateLockOptions = {
    lockTimeoutMs: 2_000,
    statementTimeoutMs: 20_000,
    idleInTransactionTimeoutMs: 10_000,
    transactionTimeoutMs: 30_000,
  };

  async function gateState() {
    const [row] = await plain.$queryRaw<{ state: string }[]>`
      SELECT "state"::text AS "state" FROM "SlaPauseGate"`;
    return row?.state;
  }

  /** The repository on `db`, with every entry point's context recorded. */
  function recorded(db: Database, options: GateLockOptions = OPTIONS) {
    const inner = createSlaPauseGateRepository(db, options);
    const seen: string[] = [];
    const repository: SlaPauseGateRepository = {
      ...inner,
      withGateLock: (fn) => {
        seen.push(`withGateLock ${contextName()}`);
        return inner.withGateLock(fn);
      },
      readFacts: () => {
        seen.push(`readFacts ${contextName()}`);
        return inner.readFacts();
      },
      readGateRecord: () => {
        seen.push(`readGateRecord ${contextName()}`);
        return inner.readGateRecord();
      },
    };
    return { repository, seen };
  }

  const service = (repository: SlaPauseGateRepository) =>
    createSlaPauseGateService({
      repository,
      clock: fixed(new Date()),
      logger: createLogger({ level: 'silent', version: 'test' }),
    });

  it('startup actions and the invariant check run as sla-pause-gate, under the gate`s own transaction', async () => {
    const raw = enforcingClient(1);
    const { db, states } = observed(raw);
    const { repository, seen } = recorded(db);
    const gate = service(repository);

    const off = await gate.runStartupAction('deactivate');
    expect(off.kind).toBe('done');
    expect(await gateState()).toBe('DORMANT');
    expect(await gate.checkInvariants()).toEqual([]);
    const on = await gate.runStartupAction('activate');
    expect(on).toMatchObject({ kind: 'done', outcome: { kind: 'activated' } });
    expect(await gateState()).toBe('ACTIVE');
    expect(await gate.checkInvariants()).toEqual([]);

    expect(seen.length).toBeGreaterThanOrEqual(4);
    for (const s of seen) expect(s).toMatch(/ system:sla-pause-gate$/);
    expect(states.length).toBeGreaterThanOrEqual(2);
    for (const s of states) expect(s).toMatchObject({ iso: 'read committed', ...EMPTY });
    // The gate-lock transactions keep their three SET LOCAL timeouts.
    expect(
      states.filter((s) => s.lock === '2s' && s.idle === '10s' && s.stmt === '20s').length,
    ).toBeGreaterThanOrEqual(2);
    expect(await connectionCarries(raw)).toMatchObject({ ...EMPTY, lock: '0', idle: '0' });
  });

  it('a lock timeout before any attempt: failed, not_attempted, no read-back; gate unchanged', async () => {
    const at = nextWindow();
    const held = await overdueTicket(orgA, at);
    const raw = enforcingClient(1);
    expect(await connectionCarries(raw)).toMatchObject(EMPTY); // a warm connection
    const { repository, seen } = recorded(raw, { ...OPTIONS, lockTimeoutMs: 500 });
    const gate = service(repository);
    expect((await gate.deactivate()).kind).toBe('deactivated');
    seen.length = 0;

    const result = await plain.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Ticket" WHERE "id" = ${held.id}::uuid FOR UPDATE`;
        return gate.runStartupAction('activate');
      },
      { timeout: 15_000 },
    );

    // LOCK TABLE "Ticket" times out before the service records an attempt: nothing to read back.
    expect(result).toEqual({ kind: 'failed', committed: 'not_attempted' });
    expect(seen).toEqual(['withGateLock system:sla-pause-gate']);
    expect(await gateState()).toBe('DORMANT');
    expect(await connectionCarries(raw)).toMatchObject(EMPTY);
    expect((await gate.activate()).kind).toBe('activated'); // restore ACTIVE
  });

  it('a fault after stamping rolls back and is read back as sla-pause-gate: not_committed', async () => {
    const raw = enforcingClient(1);
    const { db, states } = observed(raw);
    const { repository: recordedRepository, seen } = recorded(db);
    const gate = service(recordedRepository);
    expect((await gate.deactivate()).kind).toBe('deactivated');
    // A PENDING ticket with no pause start (allowed while DORMANT): activation would stamp it.
    const pending = await plain.ticket.create({
      data: {
        organizationId: orgA.organizationId,
        number: nextNumber++,
        subject: 'Background context',
        customerId: orgA.customerId,
        status: 'PENDING',
        priority: 'NORMAL',
        resolutionDueAt: null,
      },
    });
    seen.length = 0;
    states.length = 0;
    const stampedIn: string[] = [];
    const faulty: SlaPauseGateRepository = {
      ...recordedRepository,
      withGateLock: (fn) =>
        recordedRepository.withGateLock((scope) =>
          fn({
            ...scope,
            async stampPendingTickets(stampAt) {
              const stamped = await scope.stampPendingTickets(stampAt);
              expect(stamped).toBeGreaterThanOrEqual(1);
              stampedIn.push(contextName());
              throw new Error('injected fault after stamping');
            },
          }),
        ),
    };

    const result = await service(faulty).runStartupAction('activate');

    expect(result).toEqual({ kind: 'failed', committed: 'not_committed' });
    expect(stampedIn).toEqual(['system:sla-pause-gate']);
    expect(seen).toEqual([
      'withGateLock system:sla-pause-gate',
      'readGateRecord system:sla-pause-gate',
    ]);
    // Both transactions (the gate lock, then the read-back): no organization, no user.
    expect(states).toHaveLength(2);
    for (const s of states) expect(s).toMatchObject({ iso: 'read committed', ...EMPTY });
    expect(states[0]).toMatchObject({ lock: '2s', idle: '10s', stmt: '20s' });
    // The stamping rolled back with the fault.
    expect((await stored(orgA, pending.id)).slaPausedAt).toBeNull();
    expect(await gateState()).toBe('DORMANT');
    expect(await connectionCarries(raw)).toMatchObject({ ...EMPTY, lock: '0', idle: '0' });
    expect((await gate.activate()).kind).toBe('activated'); // restore ACTIVE
  });

  it('activation from inside a ticket`s tenant context is refused; the gate is unchanged', async () => {
    const before = await gateState();
    const { repository, seen } = recorded(enforcingClient(1));
    await expect(
      runWithDbContext(dbContext.tenant(orgA.organizationId, null), () =>
        service(repository).activate(),
      ),
    ).rejects.toThrow('A tenant context cannot switch to a system context.');
    expect(seen).toEqual([]);
    expect(await gateState()).toBe(before);
  });
});

describe('job store and runner on an enforcing client', () => {
  const created: string[] = [];
  const jobName = () => {
    const name = `ctx-${randomBytes(6).toString('hex')}`;
    created.push(name);
    return name;
  };

  afterAll(async () => {
    for (const name of created) {
      await plain.$executeRaw`
        UPDATE "JobSchedule" SET "currentRunId" = NULL, "leaseOwner" = NULL, "leaseExpiresAt" = NULL
        WHERE "name" = ${name}`;
      await plain.$executeRaw`DELETE FROM "JobRun" WHERE "jobName" = ${name}`;
      await plain.$executeRaw`DELETE FROM "JobSchedule" WHERE "name" = ${name}`;
    }
  });

  it('every store operation runs as jobs; leases, fences and the 5 s / 2 s timeouts unchanged', async () => {
    const raw = enforcingClient(1);
    const { db, states } = observed(raw);
    const store = createJobRepository(db);
    const name = jobName();
    const workerId = randomUUID();

    await store.probe();
    await store.seed([{ name, firstRunDelayMs: 0 }]);
    await plain.$executeRaw`
      UPDATE "JobSchedule" SET "nextRunAt" = now() - interval '1 second' WHERE "name" = ${name}`;
    const snapshot = await store.readSchedules([name]);
    expect(snapshot.schedules.map((s) => s.name)).toEqual([name]);
    const claim = await store.claim({ name, workerId, leaseMs: 120_000 });
    expect(claim.kind).toBe('claimed');
    if (claim.kind !== 'claimed') return;
    expect(await store.claim({ name, workerId: randomUUID(), leaseMs: 120_000 })).toEqual({
      kind: 'held',
    });
    expect(await store.heartbeat({ name, fence: claim.fence, workerId, leaseMs: 120_000 })).toBe(
      true,
    );
    expect(
      await store.heartbeat({ name, fence: claim.fence + 1, workerId, leaseMs: 120_000 }),
    ).toBe(false); // a stale fence never extends a lease
    expect(
      await store.finish({
        name,
        fence: claim.fence,
        runId: claim.runId,
        outcome: 'succeeded',
        nextRunDelayMs: 60_000,
        durationMs: 1,
        summary: { checked: 1 },
        errorCode: null,
      }),
    ).toBe('recorded');
    expect(await store.prune({ retentionDays: 36_500, batchSize: 1 })).toBe(0);
    expect(await store.recentRunCounts([name])).toEqual([
      { jobName: name, status: 'succeeded', count: 1 },
    ]);

    expect(warnings).toEqual([]);
    expect(states.length).toBeGreaterThanOrEqual(4);
    for (const s of states) {
      expect(s).toMatchObject({ iso: 'read committed', stmt: '5s', lock: '2s', ...EMPTY });
    }
    expect(await connectionCarries(raw)).toMatchObject({ ...EMPTY, stmt: '0', lock: '0' });
  });

  it('the runner: store calls as jobs; each body starts with no context and enters its own', async () => {
    const db = enforcingClient(2);
    const store = createJobRepository(db);
    const names = [jobName(), jobName()] as const;
    await store.seed(names.map((name) => ({ name, firstRunDelayMs: 0 })));

    type Body = { start: string; refused: unknown; inside: string; pg: State; end: string };
    const bodies = new Map<string, Body>();
    const operations = ['session-cleanup', 'sla-sweep-discovery'] as const;
    const runner = createJobRunner({
      store,
      definitions: names.map((name, i) => ({
        name,
        label: name,
        intervalMs: 3_600_000,
        async run() {
          const start = contextName();
          const refused = await pgSees(db).catch((error: unknown) => error);
          const { inside, pg } = await runWithDbContext(
            dbContext.system(operations[i]!),
            async () => ({ inside: contextName(), pg: await pgSees(db) }),
          );
          bodies.set(name, { start, refused, inside, pg, end: contextName() });
          return { fields: { checked: 1 }, notable: false };
        },
      })),
      logger: createLogger({ level: 'silent', version: 'test' }),
      timing: jobTiming(120),
      initialDelayMs: 0,
      random: () => 0,
    });

    runner.start();
    try {
      const deadline = Date.now() + 20_000;
      for (;;) {
        const done = await plain.$queryRaw<{ jobName: string; status: string; fence: unknown }[]>`
          SELECT "jobName", "status"::text AS "status", "fence" FROM "JobRun"
          WHERE "jobName" IN (${names[0]}, ${names[1]}) AND "status" <> 'running'`;
        if (done.length === 2) {
          expect(done.map((r) => r.status)).toEqual(['succeeded', 'succeeded']);
          for (const r of done) expect(Number(r.fence)).toBeGreaterThanOrEqual(1);
          break;
        }
        if (Date.now() > deadline) throw new Error('the runner did not finish both jobs');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      await runner.stop({ budgetMs: 10_000 });
    }

    names.forEach((name, i) => {
      const body = bodies.get(name)!;
      expect(body.start).toBe('none');
      expect(body.refused).toBeInstanceOf(DbContextViolationError);
      expect(body.inside).toBe(`system:${operations[i]}`);
      expect(body.pg).toMatchObject(EMPTY);
      expect(body.end).toBe('none');
    });
    expect(runner.localState(names[0]).running).toBe(false);
    expect(runner.localState(names[1]).running).toBe(false);
    expect(warnings).toEqual([]);
    expect(currentDbContext().kind).toBe('none');
  });

  it('a store call from inside another system operation is refused', async () => {
    const store = createJobRepository(enforcingClient(1));
    await expect(
      runWithDbContext(dbContext.system('sla-sweep-discovery'), () => store.readSchedules(['x'])),
    ).rejects.toThrow('A system operation cannot switch to another system operation.');
  });
});
