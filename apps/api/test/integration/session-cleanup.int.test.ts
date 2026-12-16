import { randomBytes } from 'node:crypto';
import {
  Prisma,
  dbContext,
  runWithDbContext,
  type Database,
  type TransactionClient,
} from '@pulsedesk/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { utcTimestamp } from '../../src/lib/sql-time.ts';
import { createSessionCleanupRepository } from '../../src/modules/session-cleanup/session-cleanup.repository.ts';
import {
  createSessionCleanupService,
  sessionCleanupCutoffs,
} from '../../src/modules/session-cleanup/session-cleanup.service.ts';
import {
  type AppDatabase,
  browser,
  buildIntegrationApp,
  cleanupTestData,
  createAppTestDb,
  createFixtureTestDb,
  type FixtureDatabase,
  registerOwner,
} from './helpers.ts';

const DAY = 86_400_000;
const IDLE_MINUTES = 720;
const RETENTION_DAYS = 30;

let db: FixtureDatabase;
let appDb: AppDatabase;
let built: ReturnType<typeof buildIntegrationApp>;

beforeAll(() => {
  db = createFixtureTestDb();
  appDb = createAppTestDb();
  built = buildIntegrationApp(appDb);
});

afterAll(async () => {
  await cleanupTestData(db);
  await db.$disconnect();
  await appDb.$disconnect();
});

function cleanupService(now: Date, batchSize = 100, maxBatches = 10) {
  return createSessionCleanupService({
    repository: createSessionCleanupRepository(appDb),
    clock: { now: () => now },
    retentionDays: RETENTION_DAYS,
    idleTimeoutMinutes: IDLE_MINUTES,
    batchSize,
    maxBatches,
  });
}

const ago = (now: Date, ms: number) => new Date(now.getTime() - ms);

async function session(
  userId: string,
  fields: { createdAt?: Date; lastSeenAt: Date; expiresAt: Date; revokedAt?: Date | null },
) {
  return db.session.create({
    data: {
      userId,
      tokenHash: randomBytes(32).toString('hex'),
      createdAt: fields.createdAt ?? fields.lastSeenAt,
      lastSeenAt: fields.lastSeenAt,
      expiresAt: fields.expiresAt,
      revokedAt: fields.revokedAt ?? null,
    },
  });
}

describe('session cleanup', () => {
  it('deletes only sessions ended for longer than the retention period', async () => {
    const owner = await registerOwner(built.app, 'cleanup');
    const now = new Date();
    const future = new Date(now.getTime() + 5 * DAY);
    const retention = RETENTION_DAYS * DAY;

    const keep = {
      active: await session(owner.userId, { lastSeenAt: ago(now, 60_000), expiresAt: future }),
      revokedRecently: await session(owner.userId, {
        lastSeenAt: ago(now, 2 * DAY),
        expiresAt: future,
        revokedAt: ago(now, retention - DAY),
      }),
      expiredRecently: await session(owner.userId, {
        lastSeenAt: ago(now, 20 * DAY),
        expiresAt: ago(now, retention - DAY),
      }),
      idleRecently: await session(owner.userId, {
        lastSeenAt: ago(now, retention - DAY),
        expiresAt: future,
      }),
    };
    const drop = {
      revokedLongAgo: await session(owner.userId, {
        lastSeenAt: ago(now, retention + 2 * DAY),
        expiresAt: future,
        revokedAt: ago(now, retention + DAY),
      }),
      expiredLongAgo: await session(owner.userId, {
        lastSeenAt: ago(now, retention + 5 * DAY),
        expiresAt: ago(now, retention + DAY),
      }),
      idleLongAgo: await session(owner.userId, {
        lastSeenAt: ago(now, retention + IDLE_MINUTES * 60_000 + DAY),
        expiresAt: future,
      }),
    };

    const result = await cleanupService(now).cleanup({ shouldStop: () => false });
    expect(result.deleted).toBeGreaterThanOrEqual(3);

    const left = new Set(
      (await db.session.findMany({ where: { userId: owner.userId }, select: { id: true } })).map(
        (s) => s.id,
      ),
    );
    for (const [name, row] of Object.entries(keep)) expect(left.has(row.id), name).toBe(true);
    for (const [name, row] of Object.entries(drop)) expect(left.has(row.id), name).toBe(false);
  });

  it('never deletes a session that still signs the user in, even at the boundary', async () => {
    const owner = await registerOwner(built.app, 'cleanup-live');
    const client = browser(built.app);
    await client.agent
      .post('/api/v1/auth/login')
      .set('Origin', 'http://localhost:5173')
      .send({ email: owner.email, password: 'integration-test-password' })
      .expect(200);
    // A session in use is never ended, so no cleanup run may remove it.
    await cleanupService(new Date()).cleanup({ shouldStop: () => false });
    await client.get('/api/v1/auth/session').expect(200);
  });

  it('works in bounded batches and leaves the remainder for the next run', async () => {
    const owner = await registerOwner(built.app, 'cleanup-batches');
    const now = new Date();
    const old = { lastSeenAt: ago(now, 60 * DAY), expiresAt: ago(now, 45 * DAY) };
    // Clear anything already due so the counts below are exact.
    await cleanupService(now, 1000, 100).cleanup({ shouldStop: () => false });
    for (let i = 0; i < 7; i++) await session(owner.userId, old);

    const first = await cleanupService(now, 2, 2).cleanup({ shouldStop: () => false });
    expect(first).toMatchObject({ deleted: 4, batches: 2, truncated: true });
    const second = await cleanupService(now, 2, 2).cleanup({ shouldStop: () => false });
    expect(second).toMatchObject({ deleted: 3, batches: 2, truncated: false });
    expect(
      await db.session.count({ where: { userId: owner.userId, expiresAt: { lt: now } } }),
    ).toBe(0);
  });

  it('skips a session row locked by a concurrent request instead of waiting', async () => {
    const owner = await registerOwner(built.app, 'cleanup-locked');
    const now = new Date();
    const due = await session(owner.userId, {
      lastSeenAt: ago(now, 60 * DAY),
      expiresAt: ago(now, 45 * DAY),
    });
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    const holder = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "Session" WHERE "id" = ${due.id}::uuid FOR UPDATE`;
        locked();
        await released;
      },
      { timeout: 30_000 },
    );
    await holding;
    await cleanupService(now).cleanup({ shouldStop: () => false });
    expect(await db.session.count({ where: { id: due.id } })).toBe(1);
    release();
    await holder;
    await cleanupService(now).cleanup({ shouldStop: () => false });
    expect(await db.session.count({ where: { id: due.id } })).toBe(0);
  });

  // Regression (M2.6 Stage B): the batch used to be `"id" IN (SELECT … LIMIT n FOR UPDATE
  // SKIP LOCKED)`. A nested-loop semi-join re-runs that subquery for every outer row, each run
  // locking fresh rows, so one statement deleted every due session (LIMIT 2 deleted 7).
  it('deletes at most one batch per statement, even when the planner picks a nested loop', async () => {
    const owner = await registerOwner(built.app, 'cleanup-nested-loop');
    const now = new Date();
    const old = { lastSeenAt: ago(now, 60 * DAY), expiresAt: ago(now, 45 * DAY) };
    // Clear anything already due so the counts below are exact.
    await cleanupService(now, 1000, 100).cleanup({ shouldStop: () => false });
    for (let i = 0; i < 7; i++) await session(owner.userId, old);
    const cutoffs = sessionCleanupCutoffs(now, {
      retentionDays: RETENTION_DAYS,
      idleTimeoutMinutes: IDLE_MINUTES,
    });
    const dueOfOwner = () =>
      db.session.count({ where: { userId: owner.userId, expiresAt: { lt: now } } });

    // The statement before the fix, verbatim, with a batch of 2.
    const previousBatch = Prisma.sql`
        DELETE FROM "Session"
        WHERE "id" IN (
          SELECT "id" FROM "Session"
          WHERE ("revokedAt" IS NOT NULL AND "revokedAt" < ${utcTimestamp(cutoffs.revokedBefore)})
             OR "expiresAt" < ${utcTimestamp(cutoffs.expiredBefore)}
             OR "lastSeenAt" < ${utcTimestamp(cutoffs.lastSeenBefore)}
          LIMIT ${2}
          FOR UPDATE SKIP LOCKED
        )`;

    /**
     * `work` in one transaction of the cleanup's own operation (session-cleanup) on the
     * application client, with every way to run the batch subquery only once switched off for
     * this transaction only: joins can be nested loops only, the subquery can't be made unique
     * (sort, hash aggregate) to drive the join, and its rows can't be cached (Materialize,
     * Memoize). Always rolled back: the callback never returns normally (it throws on purpose
     * after `work`, or with whatever `work` threw), so the transaction can't commit, and the
     * SET LOCAL settings end with it.
     */
    const ROLLED_BACK = new Error('rolled back on purpose');
    const NESTED_LOOPS_ONLY = [
      Prisma.sql`SET LOCAL enable_nestloop = on`,
      Prisma.sql`SET LOCAL enable_hashjoin = off`,
      Prisma.sql`SET LOCAL enable_mergejoin = off`,
      Prisma.sql`SET LOCAL enable_sort = off`,
      Prisma.sql`SET LOCAL enable_hashagg = off`,
      Prisma.sql`SET LOCAL enable_material = off`,
      Prisma.sql`SET LOCAL enable_memoize = off`,
    ];
    async function withNestedLoops<T>(work: (tx: TransactionClient) => Promise<T>): Promise<T> {
      let result: { value: T } | undefined;
      const outcome = await runWithDbContext(dbContext.system('session-cleanup'), () =>
        appDb.$transaction(async (tx) => {
          for (const setting of NESTED_LOOPS_ONLY) await tx.$executeRaw(setting);
          result = { value: await work(tx) };
          throw ROLLED_BACK;
        }),
      ).catch((error: unknown) => error);
      expect(outcome).toBe(ROLLED_BACK);
      return result!.value;
    }

    // Before the fix, the plan as executed (EXPLAIN ANALYZE runs the DELETE; rolled back): a
    // semi-join that re-runs the LIMIT 2 subquery for each outer row, with nothing caching it.
    const plan = await withNestedLoops(async (tx) =>
      (
        await tx.$queryRaw<{ 'QUERY PLAN': string }[]>(
          Prisma.sql`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) ${previousBatch}`,
        )
      ).map((row) => row['QUERY PLAN']),
    );
    const planText = plan.join('\n');
    expect(planText).toContain('Nested Loop Semi Join');
    const limits = plan.filter((line) => /->\s+Limit \(/.test(line));
    expect(limits, planText).toHaveLength(1);
    const limitLoops = Number(/loops=(\d+)/.exec(limits[0]!)?.[1]);
    expect(limitLoops, planText).toBeGreaterThan(1);
    expect(planText).not.toMatch(/Materialize|Memoize/);
    expect(await dueOfOwner()).toBe(7); // rolled back

    // Executed on its own (rolled back): one LIMIT 2 statement deletes more than two rows.
    const deletedBefore = await withNestedLoops((tx) => tx.$executeRaw(previousBatch));
    expect(deletedBefore).toBeGreaterThan(2);
    expect(await dueOfOwner()).toBe(7); // rolled back

    // The fixed repository under the same plan constraints: two at a time, never more.
    const after = await withNestedLoops(async (tx) => {
      // Only $executeRaw is used by the repository, so the transaction client stands in.
      const repository = createSessionCleanupRepository(tx as unknown as Database);
      const deleted: number[] = [];
      for (;;) {
        const count = await repository.deleteEndedBatch(cutoffs, 2);
        deleted.push(count);
        if (count < 2) break;
      }
      return deleted;
    });
    expect(after).toEqual([2, 2, 2, 1]);
    expect(await dueOfOwner()).toBe(7); // rolled back

    // And through the service as it runs in production (planner unconstrained).
    const first = await cleanupService(now, 2, 2).cleanup({ shouldStop: () => false });
    expect(first).toMatchObject({ deleted: 4, batches: 2, truncated: true });
    expect(await dueOfOwner()).toBe(3);
  });
});
