import { randomBytes } from 'node:crypto';
import { dbContext, runWithDbContext, type Database } from '@pulsedesk/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyInitError, JobSchemaError } from '../../src/lib/jobs/job-errors.ts';
import { createJobRepository, type JobStore } from '../../src/lib/jobs/job.repository.ts';
import {
  type AppDatabase,
  createAppTestDb,
  createFixtureTestDb,
  type FixtureDatabase,
} from './helpers.ts';

// The durable-job lease repository against real PostgreSQL: atomic claims under concurrency,
// fencing, abandoned-run recovery, heartbeats, retention and the migration's constraints.
// Each test uses its own job names, and removes its rows afterwards.

const W1 = '00000000-0000-4000-8000-000000000001';
const W2 = '00000000-0000-4000-8000-000000000002';
const LEASE = 120_000;

let db: FixtureDatabase;
let appDb: AppDatabase;
let store: JobStore;
const created: string[] = [];

function jobName(): string {
  const name = `t-${randomBytes(6).toString('hex')}`;
  created.push(name);
  return name;
}

async function seededDue(name = jobName()): Promise<string> {
  await store.seed([{ name, firstRunDelayMs: 0 }]);
  await db.$executeRaw`UPDATE "JobSchedule" SET "nextRunAt" = now() - interval '1 second' WHERE "name" = ${name}`;
  return name;
}

async function schedule(name: string) {
  const rows = await db.$queryRaw<Record<string, unknown>[]>`
    SELECT * FROM "JobSchedule" WHERE "name" = ${name}`;
  return rows[0]!;
}

async function runs(name: string) {
  return db.$queryRaw<Record<string, unknown>[]>`
    SELECT * FROM "JobRun" WHERE "jobName" = ${name} ORDER BY "fence"`;
}

/** Ends a lease now, as if it had run out (a crash, a stall). */
async function expireLease(name: string) {
  await db.$executeRaw`
    UPDATE "JobSchedule" SET "leaseExpiresAt" = now() - interval '1 second' WHERE "name" = ${name}`;
}

beforeAll(() => {
  db = createFixtureTestDb();
  appDb = createAppTestDb();
  store = createJobRepository(appDb);
});

afterAll(async () => {
  for (const name of created) {
    await db.$executeRaw`
      UPDATE "JobSchedule" SET "currentRunId" = NULL, "leaseOwner" = NULL, "leaseExpiresAt" = NULL
      WHERE "name" = ${name}`;
    await db.$executeRaw`DELETE FROM "JobRun" WHERE "jobName" = ${name}`;
    await db.$executeRaw`DELETE FROM "JobSchedule" WHERE "name" = ${name}`;
  }
  await db.$disconnect();
  await appDb.$disconnect();
});

describe('probe', () => {
  it('accepts the migrated tables', async () => {
    await expect(store.probe()).resolves.toBeUndefined();
  });

  it('reports missing tables as TABLES_MISSING (a fallback reason)', async () => {
    const error = await store
      .probe({ tableNames: ['JobSchedule_missing'] })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JobSchemaError);
    expect(classifyInitError(error)).toBe('TABLES_MISSING');
  });

  it('classifies a missing column (42703) as SCHEMA_MISMATCH and a missing table (42P01) as TABLES_MISSING', async () => {
    const column = await db.$queryRaw`SELECT "noSuchColumn" FROM "JobSchedule"`.catch(
      (e: unknown) => e,
    );
    expect(classifyInitError(column)).toBe('SCHEMA_MISMATCH');
    const table = await db.$queryRaw`SELECT 1 FROM "NoSuchJobTable"`.catch((e: unknown) => e);
    expect(classifyInitError(table)).toBe('TABLES_MISSING');
  });
});

describe('seed', () => {
  it('creates a row once under simultaneous startups and never overwrites one', async () => {
    const name = jobName();
    await Promise.all(
      Array.from({ length: 5 }, () => store.seed([{ name, firstRunDelayMs: 30_000 }])),
    );
    const first = await schedule(name);
    await db.$executeRaw`UPDATE "JobSchedule" SET "fence" = 7, "consecutiveFailures" = 2 WHERE "name" = ${name}`;
    await store.seed([{ name, firstRunDelayMs: 0 }]);
    const after = await schedule(name);
    expect(after.nextRunAt).toEqual(first.nextRunAt);
    expect(after).toMatchObject({ fence: 7, consecutiveFailures: 2 });
  });

  it('schedules a new row from the database clock', async () => {
    const name = jobName();
    await store.seed([{ name, firstRunDelayMs: 30_000 }]);
    const { now, schedules } = await store.readSchedules([name]);
    const delay = schedules[0]!.nextRunAt.getTime() - now.getTime();
    expect(delay).toBeGreaterThan(25_000);
    expect(delay).toBeLessThanOrEqual(30_000);
  });

  it('reads instants as absolute times, whatever the session time zone', async () => {
    // The pg adapter mislabels a timestamptz's local time as UTC (db-time.ts, fromEpochMs); this
    // local server runs far from UTC, so reading timestamptz values directly would fail here.
    const name = jobName();
    await store.seed([{ name, firstRunDelayMs: 30_000 }]);
    const before = Date.now();
    const plain = await store.readSchedules([name]);
    expect(plain.now.getTime()).toBeGreaterThan(before - 5_000);
    expect(plain.now.getTime()).toBeLessThan(Date.now() + 5_000);
    // The jobs operation's own context, entered before the transaction as the runner does.
    const shifted = await runWithDbContext(dbContext.system('jobs'), () =>
      appDb.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT set_config('TimeZone', 'Pacific/Kiritimati', true)`;
        // Only $queryRaw is used by readSchedules, so the transaction client stands in for db.
        return createJobRepository(tx as unknown as Database).readSchedules([name]);
      }),
    );
    expect(shifted.schedules[0]!.nextRunAt).toEqual(plain.schedules[0]!.nextRunAt);
    expect(Math.abs(shifted.now.getTime() - plain.now.getTime())).toBeLessThan(5_000);
  });
});

describe('claim', () => {
  it('lets exactly one of five concurrent claimers win, with fence 1 and one running run', async () => {
    const name = await seededDue();
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        store.claim({ name, workerId: i === 0 ? W1 : W2, leaseMs: LEASE }),
      ),
    );
    const claimed = results.filter((r) => r.kind === 'claimed');
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({ fence: 1, attempt: 1, recoveredAbandoned: false });
    const rows = await runs(name);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'running', fence: 1, finishedAt: null });
    expect((await schedule(name)).currentRunId).toBe(rows[0]!.id);
  });

  it('refuses a job that is not due, or whose lease is still held', async () => {
    const name = jobName();
    await store.seed([{ name, firstRunDelayMs: 60_000 }]);
    expect(await store.claim({ name, workerId: W1, leaseMs: LEASE })).toEqual({ kind: 'not_due' });
    await db.$executeRaw`UPDATE "JobSchedule" SET "nextRunAt" = now() - interval '1 second' WHERE "name" = ${name}`;
    expect((await store.claim({ name, workerId: W1, leaseMs: LEASE })).kind).toBe('claimed');
    expect(await store.claim({ name, workerId: W2, leaseMs: LEASE })).toEqual({ kind: 'held' });
  });

  it('is all-or-nothing: a failure after the run insert leaves no lease and no run', async () => {
    const name = await seededDue();
    // A stray running run makes the claim's insert violate "one running run per job".
    await db.$executeRaw`
      INSERT INTO "JobRun" ("id", "jobName", "fence", "workerId", "attempt", "status", "startedAt")
      VALUES (gen_random_uuid(), ${name}, 99, ${W2}::uuid, 1, 'running', now())`;
    await expect(store.claim({ name, workerId: W1, leaseMs: LEASE })).rejects.toThrow();
    expect(await schedule(name)).toMatchObject({
      fence: 0,
      leaseOwner: null,
      leaseExpiresAt: null,
      currentRunId: null,
    });
    expect(await runs(name)).toHaveLength(1); // only the stray one
    await db.$executeRaw`UPDATE "JobRun" SET "status" = 'abandoned', "finishedAt" = now() WHERE "jobName" = ${name}`;
  });

  it('recovers a crashed holder: after expiry the old run is abandoned and the fence moves on', async () => {
    const name = await seededDue();
    const first = await store.claim({ name, workerId: W1, leaseMs: LEASE });
    expect(first.kind).toBe('claimed');
    await expireLease(name); // the holder died without recording anything
    const second = await store.claim({ name, workerId: W2, leaseMs: LEASE });
    expect(second).toMatchObject({
      kind: 'claimed',
      fence: 2,
      attempt: 2,
      recoveredAbandoned: true,
    });
    const [old, current] = await runs(name);
    expect(old).toMatchObject({ status: 'abandoned', errorCode: 'LEASE_EXPIRED' });
    expect(old!.finishedAt).not.toBeNull();
    expect(current).toMatchObject({ status: 'running', fence: 2 });
    expect(await schedule(name)).toMatchObject({
      lastStatus: 'abandoned',
      consecutiveFailures: 1,
      leaseOwner: W2,
    });
  });
});

describe('fencing', () => {
  it('refuses a stale holder: its heartbeat fails and its finish writes nothing', async () => {
    const name = await seededDue();
    const stale = await store.claim({ name, workerId: W1, leaseMs: LEASE });
    if (stale.kind !== 'claimed') throw new Error('no claim');
    await expireLease(name);
    const fresh = await store.claim({ name, workerId: W2, leaseMs: LEASE });
    if (fresh.kind !== 'claimed') throw new Error('no claim');
    const before = await schedule(name);

    expect(await store.heartbeat({ name, fence: stale.fence, workerId: W1, leaseMs: LEASE })).toBe(
      false,
    );
    expect(
      await store.finish({
        name,
        fence: stale.fence,
        runId: stale.runId,
        outcome: 'succeeded',
        nextRunDelayMs: 60_000,
        durationMs: 10,
        summary: { checked: 1 },
        errorCode: null,
      }),
    ).toBe('lease_lost');
    expect(await schedule(name)).toEqual(before);
    expect((await runs(name)).map((r) => r.status)).toEqual(['abandoned', 'running']);

    expect(
      await store.finish({
        name,
        fence: fresh.fence,
        runId: fresh.runId,
        outcome: 'succeeded',
        nextRunDelayMs: 60_000,
        durationMs: 10,
        summary: { checked: 2, truncated: false },
        errorCode: null,
      }),
    ).toBe('recorded');
    expect((await runs(name))[1]).toMatchObject({
      status: 'succeeded',
      summary: { checked: 2, truncated: false },
    });
  });

  it('extends only a live lease; an expired one stays expired, but may still finish if untaken', async () => {
    const name = await seededDue();
    const claim = await store.claim({ name, workerId: W1, leaseMs: LEASE });
    if (claim.kind !== 'claimed') throw new Error('no claim');
    expect(await store.heartbeat({ name, fence: claim.fence, workerId: W1, leaseMs: LEASE })).toBe(
      true,
    );
    expect(await store.heartbeat({ name, fence: claim.fence, workerId: W2, leaseMs: LEASE })).toBe(
      false,
    );
    await expireLease(name);
    expect(await store.heartbeat({ name, fence: claim.fence, workerId: W1, leaseMs: LEASE })).toBe(
      false,
    );
    expect(
      await store.finish({
        name,
        fence: claim.fence,
        runId: claim.runId,
        outcome: 'interrupted',
        nextRunDelayMs: 0,
        durationMs: 5,
        summary: null,
        errorCode: null,
      }),
    ).toBe('recorded');
    expect(await schedule(name)).toMatchObject({
      leaseOwner: null,
      currentRunId: null,
      lastStatus: 'interrupted',
    });
  });

  it('records outcomes: failures count up with a code, success resets them, interrupted keeps them', async () => {
    const name = await seededDue();
    const cycle = async (
      outcome: 'succeeded' | 'failed' | 'interrupted',
      errorCode: string | null,
    ) => {
      await db.$executeRaw`UPDATE "JobSchedule" SET "nextRunAt" = now() - interval '1 second' WHERE "name" = ${name}`;
      const c = await store.claim({ name, workerId: W1, leaseMs: LEASE });
      if (c.kind !== 'claimed') throw new Error('no claim');
      await store.finish({
        name,
        fence: c.fence,
        runId: c.runId,
        outcome,
        nextRunDelayMs: 30_000,
        durationMs: 1,
        summary: null,
        errorCode,
      });
      return schedule(name);
    };
    expect(await cycle('failed', 'P2034')).toMatchObject({
      consecutiveFailures: 1,
      lastErrorCode: 'P2034',
    });
    expect(await cycle('failed', 'not a code!')).toMatchObject({
      consecutiveFailures: 2,
      lastErrorCode: 'UNHANDLED',
    });
    expect(await cycle('interrupted', null)).toMatchObject({ consecutiveFailures: 2 });
    const ok = await cycle('succeeded', null);
    expect(ok).toMatchObject({
      consecutiveFailures: 0,
      lastErrorCode: null,
      lastStatus: 'succeeded',
    });
    expect(ok.lastSucceededAt).not.toBeNull();
    const counts = await store.recentRunCounts([name]);
    expect(counts).toEqual(
      expect.arrayContaining([
        { jobName: name, status: 'failed', count: 2 },
        { jobName: name, status: 'succeeded', count: 1 },
        { jobName: name, status: 'interrupted', count: 1 },
      ]),
    );
  });
});

describe('retention', () => {
  it('deletes only old finished runs, never a running or current one', async () => {
    const name = await seededDue();
    for (let i = 0; i < 3; i++) {
      await db.$executeRaw`UPDATE "JobSchedule" SET "nextRunAt" = now() - interval '1 second' WHERE "name" = ${name}`;
      const c = await store.claim({ name, workerId: W1, leaseMs: LEASE });
      if (c.kind !== 'claimed') throw new Error('no claim');
      await store.finish({
        name,
        fence: c.fence,
        runId: c.runId,
        outcome: 'succeeded',
        nextRunDelayMs: 0,
        durationMs: 1,
        summary: null,
        errorCode: null,
      });
    }
    await db.$executeRaw`UPDATE "JobRun" SET "startedAt" = now() - interval '40 days', "finishedAt" = now() - interval '40 days' WHERE "jobName" = ${name}`;
    const current = await store.claim({ name, workerId: W1, leaseMs: LEASE });
    if (current.kind !== 'claimed') throw new Error('no claim');
    // Make the running run look ancient too: still never deleted.
    await db.$executeRaw`UPDATE "JobRun" SET "startedAt" = now() - interval '40 days' WHERE "id" = ${current.runId}::uuid`;

    expect(await store.prune({ retentionDays: 14, batchSize: 2 })).toBeGreaterThanOrEqual(1);
    while ((await store.prune({ retentionDays: 14, batchSize: 1000 })) > 0) {
      /* drain every batch */
    }
    const left = await runs(name);
    expect(left.map((r) => r.status)).toEqual(['running']);
    // The schedule's current run can't be deleted at all.
    await expect(
      db.$executeRaw`DELETE FROM "JobRun" WHERE "id" = ${current.runId}::uuid`,
    ).rejects.toThrow();
  });

  it('keeps recent finished runs', async () => {
    const name = await seededDue();
    const c = await store.claim({ name, workerId: W1, leaseMs: LEASE });
    if (c.kind !== 'claimed') throw new Error('no claim');
    await store.finish({
      name,
      fence: c.fence,
      runId: c.runId,
      outcome: 'failed',
      nextRunDelayMs: 0,
      durationMs: 1,
      summary: null,
      errorCode: 'P1001',
    });
    await store.prune({ retentionDays: 1, batchSize: 1000 });
    expect(await runs(name)).toHaveLength(1);
  });
});

describe('constraints', () => {
  it('refuses inconsistent rows whatever the application does', async () => {
    const name = await seededDue();
    const insertRun = (
      status: string,
      finished: boolean,
      summary: string | null,
      code: string | null,
    ) =>
      db.$executeRaw`
        INSERT INTO "JobRun" ("id", "jobName", "fence", "workerId", "attempt", "status", "startedAt", "finishedAt", "summary", "errorCode")
        VALUES (gen_random_uuid(), ${name}, ${Math.floor(Math.random() * 1e6) + 1}::int, ${W1}::uuid, 1, ${status}, now(),
                ${finished ? new Date() : null}::timestamptz, ${summary}::jsonb, ${code})`;
    await expect(insertRun('running', true, null, null)).rejects.toThrow(); // finished but running
    await expect(insertRun('succeeded', false, null, null)).rejects.toThrow(); // done, no finish
    await expect(insertRun('exploded', true, null, null)).rejects.toThrow(); // unknown status
    await expect(insertRun('failed', true, '[1,2]', null)).rejects.toThrow(); // summary not an object
    await expect(insertRun('failed', true, null, 'has spaces')).rejects.toThrow(); // code format
    await insertRun('running', false, null, null);
    await expect(insertRun('running', false, null, null)).rejects.toThrow(); // two running
    await db.$executeRaw`UPDATE "JobRun" SET "status" = 'abandoned', "finishedAt" = now() WHERE "jobName" = ${name}`;
    // Half a lease is refused.
    await expect(
      db.$executeRaw`UPDATE "JobSchedule" SET "leaseOwner" = ${W1}::uuid WHERE "name" = ${name}`,
    ).rejects.toThrow();
    await expect(
      db.$executeRaw`INSERT INTO "JobSchedule" ("name", "nextRunAt") VALUES ('Bad Name', now())`,
    ).rejects.toThrow();
  });
});
