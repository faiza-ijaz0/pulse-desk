import { randomUUID } from 'node:crypto';
import {
  createPrismaClient,
  dbContext,
  postgresErrorCode,
  runWithDbContext,
  type Database,
  type TransactionClient,
} from '@pulsedesk/db';
import { afterAll, describe, expect, it } from 'vitest';
import { createJobRepository } from '../../src/lib/jobs/job.repository.ts';
import { createAnalyticsRepository } from '../../src/modules/analytics/analytics.repository.ts';
import { createDashboardRepository } from '../../src/modules/dashboard/dashboard.repository.ts';
import { createSlaPauseGateRepository } from '../../src/modules/sla/sla-pause-gate.repository.ts';
import { createTicketsRepository } from '../../src/modules/tickets/tickets.repository.ts';
import { testDatabaseUrl } from './helpers.ts';

/**
 * The transaction sites migrated to runTransaction (Phase 3, M2.2) keep their characteristics.
 * Each repository runs on an observing wrapper: the wrapper's own first statement in every
 * transaction reads the state runTransaction set up before the repository's callback, so the
 * isolation level, READ ONLY, the SET LOCAL timeouts and the database context are seen exactly
 * as the repository's first query sees them.
 */
type State = {
  iso: string;
  ro: string;
  stmt: string;
  lock: string;
  idle: string;
  org: string;
};

const clients: Database[] = [];
function client(options: { max?: number; context?: boolean } = {}): Database {
  const db = createPrismaClient({
    connectionString: testDatabaseUrl(),
    tenantGuard: true,
    maxConnections: options.max ?? 2,
    ...(options.context && { dbContext: { apply: 'on', violations: 'enforce' } }),
  });
  clients.push(db);
  return db;
}

afterAll(() => Promise.all(clients.map((db) => db.$disconnect())));

const STATE_SQL = `
  SELECT current_setting('transaction_isolation') AS iso,
         current_setting('transaction_read_only') AS ro,
         current_setting('statement_timeout') AS stmt,
         current_setting('lock_timeout') AS lock,
         current_setting('idle_in_transaction_session_timeout') AS idle,
         coalesce(current_setting('app.org_id', true), '') AS org`;

const readState = async (tx: Pick<TransactionClient, '$queryRawUnsafe'>) =>
  (await tx.$queryRawUnsafe<State[]>(STATE_SQL))[0]!;

/**
 * `db`, with every interactive transaction observed. `failFirst`: the first transaction then
 * fails with a serialization failure (40001), as a concurrent writer would make it.
 */
function observed(db: Database, failFirst = false) {
  const states: State[] = [];
  const options: unknown[] = [];
  const wrapped = new Proxy(db, {
    get(target, property) {
      if (property !== '$transaction') {
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      }
      return (fn: (tx: TransactionClient) => Promise<unknown>, opts?: unknown) => {
        options.push(opts);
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
  return { db: wrapped, states, options };
}

/** The pooled connection's own state, outside any transaction. */
async function sessionState(db: Database) {
  return readState(db);
}

const DEFAULTS = { stmt: '0', lock: '0', idle: '0' };

describe('migrated transaction sites keep their characteristics (runtime role)', () => {
  it('dashboard: REPEATABLE READ and READ ONLY, before its first query', async () => {
    const { db, states } = observed(client());
    const now = new Date();
    await createDashboardRepository(db).snapshot(
      { organizationId: randomUUID(), assigneeUserId: null },
      now,
      new Date(now.getTime() - 7 * 86_400_000),
    );
    expect(states).toEqual([{ iso: 'repeatable read', ro: 'on', ...DEFAULTS, org: '' }]);
  });

  it('analytics: REPEATABLE READ and READ ONLY, before its first query', async () => {
    const { db, states } = observed(client());
    const end = new Date();
    const start = new Date(end.getTime() - 86_400_000);
    await createAnalyticsRepository(db).snapshot(
      { organizationId: randomUUID(), userId: null },
      { bounds: [start, end], now: end },
    );
    expect(states).toEqual([{ iso: 'repeatable read', ro: 'on', ...DEFAULTS, org: '' }]);
  });

  it('SLA pause gate: READ COMMITTED with its three SET LOCAL timeouts, then none after', async () => {
    const raw = client({ max: 1 });
    const { db, states } = observed(raw);
    const gate = createSlaPauseGateRepository(db, {
      lockTimeoutMs: 250,
      statementTimeoutMs: 1_500,
      idleInTransactionTimeoutMs: 5_000,
      transactionTimeoutMs: 10_000,
    });
    await gate.withGateLock(() => Promise.resolve());
    await gate.readGateRecord();
    // A failure inside the gate lock rolls back; the timeouts end with the transaction.
    await expect(
      gate.withGateLock(() => Promise.reject(new Error('activation failed'))),
    ).rejects.toThrow('activation failed');

    const gateLock = {
      iso: 'read committed',
      ro: 'off',
      stmt: '1500ms',
      lock: '250ms',
      idle: '5s',
    };
    expect(states).toEqual([
      { ...gateLock, org: '' },
      { iso: 'read committed', ro: 'off', ...DEFAULTS, stmt: '1500ms', org: '' },
      { ...gateLock, org: '' },
    ]);
    expect(await sessionState(raw)).toMatchObject({ ...DEFAULTS, iso: 'read committed' });
  });

  it('SLA pause gate: invalid timeouts still fail when the repository is made', () => {
    expect(() =>
      createSlaPauseGateRepository(client(), {
        lockTimeoutMs: 0,
        statementTimeoutMs: 1_500,
        idleInTransactionTimeoutMs: 5_000,
        transactionTimeoutMs: 10_000,
      }),
    ).toThrow(/lockTimeoutMs must be a positive integer/);
  });

  it('jobs: every transaction (the heartbeat included) has the 5 s statement and 2 s lock timeouts', async () => {
    const raw = client({ max: 1 });
    const { db, states, options } = observed(raw);
    const store = createJobRepository(db);
    const name = `m22-${randomUUID().slice(0, 8)}`;
    expect(await store.heartbeat({ name, fence: 1, workerId: randomUUID(), leaseMs: 1_000 })).toBe(
      false,
    );
    expect(await store.prune({ retentionDays: 36_500, batchSize: 1 })).toBe(0);
    const job = { iso: 'read committed', ro: 'off', stmt: '5s', lock: '2s', idle: '0', org: '' };
    expect(states).toEqual([job, job]);
    expect(options).toEqual([
      expect.objectContaining({ maxWait: 2_000, timeout: 10_000 }),
      expect.objectContaining({ maxWait: 2_000, timeout: 10_000 }),
    ]);
    expect(await sessionState(raw)).toMatchObject(DEFAULTS);
  });

  it('tickets: READ COMMITTED pinned, no other characteristics', async () => {
    const { db, states } = observed(client());
    expect(await createTicketsRepository(db).write(randomUUID(), () => Promise.resolve('ok'))).toBe(
      'ok',
    );
    expect(states).toEqual([{ iso: 'read committed', ro: 'off', ...DEFAULTS, org: '' }]);
  });
});

describe('a migrated site on a context-applying client (as M2.4 will run it)', () => {
  const orgA = randomUUID();

  it('the retry (withTransactionRetry) gets the tenant context again; nothing leaks between attempts', async () => {
    const raw = client({ max: 1, context: true });
    const { db, states } = observed(raw, true);
    const tickets = createTicketsRepository(db);
    const result = await runWithDbContext(dbContext.tenant(orgA, null), () =>
      tickets.write(orgA, () => Promise.resolve('written')),
    );
    expect(result).toBe('written');
    const attempt = { iso: 'read committed', ro: 'off', ...DEFAULTS, org: orgA };
    expect(states).toEqual([attempt, attempt]);
    // Between and after the attempts, the pooled connection carries no context.
    const after = await runWithDbContext(dbContext.system('health'), () => sessionState(raw));
    expect(after.org).toBe('');
  });

  it('characteristics come before the context: a read-only site sees both', async () => {
    const { db, states } = observed(client({ context: true }));
    const now = new Date();
    await runWithDbContext(dbContext.tenant(orgA, null), () =>
      createDashboardRepository(db).snapshot(
        { organizationId: orgA, assigneeUserId: null },
        now,
        new Date(now.getTime() - 86_400_000),
      ),
    );
    expect(states).toEqual([{ iso: 'repeatable read', ro: 'on', ...DEFAULTS, org: orgA }]);
  });

  it('a failure that is not retryable rolls back once and is not retried', async () => {
    const { db, states } = observed(client({ context: true }));
    const tickets = createTicketsRepository(db);
    const failure = await runWithDbContext(dbContext.tenant(orgA, null), () =>
      tickets.write(orgA, () => Promise.reject(new Error('handler failed'))),
    ).catch((error: unknown) => error);
    expect(failure).toEqual(new Error('handler failed'));
    expect(postgresErrorCode(failure)).toBeUndefined();
    expect(states).toHaveLength(1);
  });
});
