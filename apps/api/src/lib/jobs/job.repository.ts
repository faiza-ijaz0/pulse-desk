import { randomUUID } from 'node:crypto';
import { Prisma, dbContext, runTransaction, runWithDbContext, type Database } from '@pulsedesk/db';
import { fromEpochMs } from '../db-time.ts';
import { withTransactionRetry } from '../transactions.ts';
import { JobSchemaError, sanitizeErrorCode } from './job-errors.ts';

/**
 * PostgreSQL storage for durable background jobs (docs/architecture/background-jobs.md):
 * schedule seeding, lease claims with a fencing counter, heartbeats, fenced completion, and
 * run-history retention. Every decision about time uses the database's clock
 * (`now()` inside a transaction, `statement_timestamp()` in a single statement), never this
 * process's, so instances with skewed clocks still agree on who holds a lease.
 *
 * All SQL is tagged-template raw SQL: values are bound parameters, never interpolated text.
 * Every transaction sets its own statement and lock timeouts (transaction-local, so they work
 * through Neon's pooled connection), and no statement waits on a row lock it can skip.
 */

/** A statement this store runs may take this long before PostgreSQL cancels it. */
export const JOB_STATEMENT_TIMEOUT_MS = 5_000;
/** How long a statement may wait for a lock (e.g. a heartbeat behind a concurrent claim). */
export const JOB_LOCK_TIMEOUT_MS = 2_000;
/**
 * Every job transaction: waiting for a connection, then the whole transaction, and the
 * transaction-local (SET LOCAL) timeouts that runTransaction applies before the callback.
 */
const TRANSACTION_OPTIONS = {
  maxWait: 2_000,
  timeout: 10_000,
  statementTimeoutMs: JOB_STATEMENT_TIMEOUT_MS,
  lockTimeoutMs: JOB_LOCK_TIMEOUT_MS,
} as const;

export type RunOutcome = 'succeeded' | 'failed' | 'interrupted';

export type JobScheduleRow = {
  name: string;
  nextRunAt: Date;
  fence: number;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  currentRunId: string | null;
  lastStartedAt: Date | null;
  lastFinishedAt: Date | null;
  lastSucceededAt: Date | null;
  lastFailedAt: Date | null;
  lastStatus: string | null;
  lastErrorCode: string | null;
  consecutiveFailures: number;
};

export type ScheduleSnapshot = { now: Date; schedules: JobScheduleRow[] };

export type ClaimResult =
  | {
      kind: 'claimed';
      runId: string;
      fence: number;
      attempt: number;
      /** A previous holder's run was still marked running: it is now `abandoned`. */
      recoveredAbandoned: boolean;
    }
  /** Another transaction is claiming it right now, or the row doesn't exist. */
  | { kind: 'busy' }
  | { kind: 'not_due' }
  /** Someone holds an unexpired lease. */
  | { kind: 'held' };

export type FinishInput = {
  name: string;
  fence: number;
  runId: string;
  outcome: RunOutcome;
  /** When the job runs next, from the database's now. */
  nextRunDelayMs: number;
  durationMs: number;
  summary: Record<string, number | boolean> | null;
  errorCode: string | null;
};

export type RunCount = { jobName: string; status: string; count: number };

export type JobStore = {
  /** Throws JobSchemaError (or the database's error) unless the tables are usable. */
  probe(options?: { tableNames?: readonly string[] }): Promise<void>;
  /** Creates missing schedule rows; never changes an existing one. */
  seed(jobs: readonly { name: string; firstRunDelayMs: number }[]): Promise<void>;
  readSchedules(names: readonly string[]): Promise<ScheduleSnapshot>;
  claim(input: { name: string; workerId: string; leaseMs: number }): Promise<ClaimResult>;
  /** true: the lease was extended. false: it is lost (fence moved on, or already expired). */
  heartbeat(input: {
    name: string;
    fence: number;
    workerId: string;
    leaseMs: number;
  }): Promise<boolean>;
  /** 'lease_lost': a newer claim took over; nothing was written. */
  finish(input: FinishInput): Promise<'recorded' | 'lease_lost'>;
  /** Deletes up to `batchSize` finished runs older than `retentionDays`; returns the count. */
  prune(input: { retentionDays: number; batchSize: number }): Promise<number>;
  /** Runs started in the last 24 hours, per job and status. */
  recentRunCounts(names: readonly string[]): Promise<RunCount[]>;
};

export const JOB_TABLES = ['JobSchedule', 'JobRun'] as const;

/** Constraints and indexes the lease logic relies on: without them, fall back (SCHEMA_MISMATCH). */
const REQUIRED_CONSTRAINTS = [
  'JobSchedule_lease_consistent',
  'JobSchedule_currentRunId_fkey',
  'JobRun_status',
  'JobRun_finished_iff_done',
  'JobRun_jobName_fkey',
] as const;
const REQUIRED_INDEXES = ['JobRun_jobName_fence_key', 'JobRun_one_running_per_job_key'] as const;

/** Only numbers and booleans are ever stored as a run's summary: never IDs or text. */
export function sanitizeSummary(
  fields: Record<string, unknown> | null | undefined,
): Record<string, number | boolean> | null {
  if (!fields) return null;
  const summary: Record<string, number | boolean> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(key)) continue;
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      summary[key] = value;
    }
  }
  return Object.keys(summary).length > 0 ? summary : null;
}

const ms = (value: number) => Math.max(0, Math.round(value));

/**
 * A timestamptz expression as epoch milliseconds (float8, NULL stays NULL): never read a
 * timestamptz into JavaScript directly (see fromEpochMs in db-time.ts). The argument is a
 * fixed column name or function from this file, never input.
 */
const EPOCH_MS = (expression: string) =>
  Prisma.raw(`floor(extract(epoch FROM ${expression}) * 1000)::float8`);

function scheduleRow(row: Record<string, unknown>): JobScheduleRow {
  const date = (v: unknown) => (v === null || v === undefined ? null : fromEpochMs(v));
  return {
    name: String(row.name),
    nextRunAt: fromEpochMs(row.nextRunAt),
    fence: Number(row.fence),
    leaseOwner: (row.leaseOwner as string | null) ?? null,
    leaseExpiresAt: date(row.leaseExpiresAt),
    currentRunId: (row.currentRunId as string | null) ?? null,
    lastStartedAt: date(row.lastStartedAt),
    lastFinishedAt: date(row.lastFinishedAt),
    lastSucceededAt: date(row.lastSucceededAt),
    lastFailedAt: date(row.lastFailedAt),
    lastStatus: (row.lastStatus as string | null) ?? null,
    lastErrorCode: (row.lastErrorCode as string | null) ?? null,
    consecutiveFailures: Number(row.consecutiveFailures),
  };
}

/**
 * Every store call runs as the allowlisted system operation `jobs` (Phase 3, M2.5): the job
 * tables are system data, read and written across all jobs. One scope per call, never around
 * the runner itself, so a job body (which enters its own context) starts from none and no
 * job ever runs in another's context.
 */
export function asJobsOperation(store: JobStore): JobStore {
  const scoped = {} as Record<string, unknown>;
  for (const [name, method] of Object.entries(store) as [string, (...a: unknown[]) => unknown][]) {
    scoped[name] = (...args: unknown[]) =>
      runWithDbContext(dbContext.system('jobs'), () => method(...args));
  }
  return scoped as JobStore;
}

export function createJobRepository(db: Database): JobStore {
  return asJobsOperation({
    async probe({ tableNames = JOB_TABLES } = {}) {
      const names = [...tableNames];
      const tables = await db.$queryRaw<{ relname: string }[]>`
        SELECT c."relname" FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n."oid" = c."relnamespace"
        WHERE n."nspname" = current_schema() AND c."relkind" = 'r'
          AND c."relname" = ANY(${names}::text[])`;
      if (tables.length !== new Set(names).size) throw new JobSchemaError('TABLES_MISSING');
      if (tableNames !== JOB_TABLES) return; // a test probing other names stops here

      // Every column this store reads or writes: a missing one fails with 42703.
      await db.$queryRaw`
        SELECT "name", "nextRunAt", "fence", "leaseOwner", "leaseExpiresAt", "currentRunId",
               "lastStartedAt", "lastFinishedAt", "lastSucceededAt", "lastFailedAt",
               "lastStatus", "lastErrorCode", "consecutiveFailures"
        FROM "JobSchedule" LIMIT 0`;
      await db.$queryRaw`
        SELECT "id", "jobName", "fence", "workerId", "attempt", "status", "startedAt",
               "finishedAt", "durationMs", "summary", "errorCode"
        FROM "JobRun" LIMIT 0`;

      const constraints = await db.$queryRaw<{ name: string }[]>`
        SELECT con."conname" AS "name" FROM pg_catalog.pg_constraint con
        JOIN pg_catalog.pg_class c ON c."oid" = con."conrelid"
        JOIN pg_catalog.pg_namespace n ON n."oid" = c."relnamespace"
        WHERE n."nspname" = current_schema() AND c."relname" IN ('JobSchedule', 'JobRun')
        UNION ALL
        SELECT i."relname" AS "name" FROM pg_catalog.pg_index x
        JOIN pg_catalog.pg_class i ON i."oid" = x."indexrelid"
        JOIN pg_catalog.pg_class c ON c."oid" = x."indrelid"
        JOIN pg_catalog.pg_namespace n ON n."oid" = c."relnamespace"
        WHERE n."nspname" = current_schema() AND c."relname" IN ('JobSchedule', 'JobRun')`;
      const present = new Set(constraints.map((c) => c.name));
      for (const required of [...REQUIRED_CONSTRAINTS, ...REQUIRED_INDEXES]) {
        if (!present.has(required)) throw new JobSchemaError('SCHEMA_MISMATCH');
      }
    },

    async seed(jobs) {
      if (jobs.length === 0) return;
      const names = jobs.map((j) => j.name);
      const delays = jobs.map((j) => ms(j.firstRunDelayMs));
      // Concurrent startups: the primary key makes one insert win; the rest do nothing, and an
      // existing row (with its schedule and lease) is never overwritten.
      await db.$executeRaw`
        INSERT INTO "JobSchedule" ("name", "nextRunAt")
        SELECT j."name", statement_timestamp() + j."delayMs" * interval '1 millisecond'
        FROM unnest(${names}::text[], ${delays}::int[]) AS j("name", "delayMs")
        ON CONFLICT ("name") DO NOTHING`;
    },

    async readSchedules(names) {
      const rows = await db.$queryRaw<Record<string, unknown>[]>`
        SELECT "name", ${EPOCH_MS('"nextRunAt"')} AS "nextRunAt", "fence", "leaseOwner",
               ${EPOCH_MS('"leaseExpiresAt"')} AS "leaseExpiresAt", "currentRunId",
               ${EPOCH_MS('"lastStartedAt"')} AS "lastStartedAt",
               ${EPOCH_MS('"lastFinishedAt"')} AS "lastFinishedAt",
               ${EPOCH_MS('"lastSucceededAt"')} AS "lastSucceededAt",
               ${EPOCH_MS('"lastFailedAt"')} AS "lastFailedAt",
               "lastStatus", "lastErrorCode", "consecutiveFailures",
               ${EPOCH_MS('statement_timestamp()')} AS "now"
        FROM "JobSchedule" WHERE "name" = ANY(${[...names]}::text[])
        ORDER BY "name"`;
      const now = rows[0] ? fromEpochMs(rows[0].now) : await databaseNow(db);
      return { now, schedules: rows.map(scheduleRow) };
    },

    claim({ name, workerId, leaseMs }) {
      return withTransactionRetry(() =>
        runTransaction(
          db,
          async (tx): Promise<ClaimResult> => {
            // SKIP LOCKED: a concurrent claimer holds the row, so this one simply isn't it.
            const rows = await tx.$queryRaw<
              {
                fence: number | bigint;
                currentRunId: string | null;
                consecutiveFailures: number | bigint;
                due: boolean;
                free: boolean;
              }[]
            >`
            SELECT "fence", "currentRunId", "consecutiveFailures",
                   ("nextRunAt" <= now()) AS "due",
                   ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= now()) AS "free"
            FROM "JobSchedule" WHERE "name" = ${name}
            FOR UPDATE SKIP LOCKED`;
            const row = rows[0];
            if (!row) return { kind: 'busy' };
            if (!row.free) return { kind: 'held' };
            if (!row.due) return { kind: 'not_due' };

            let failures = Number(row.consecutiveFailures);
            let recoveredAbandoned = false;
            if (row.currentRunId !== null) {
              // The previous holder's lease expired without a recorded outcome (a crash, a
              // kill, a stall): its run is abandoned. Its fence is about to be superseded, so it
              // can no longer write anything.
              const abandoned = await tx.$executeRaw`
              UPDATE "JobRun"
              SET "status" = 'abandoned', "finishedAt" = now(), "errorCode" = 'LEASE_EXPIRED',
                  "durationMs" = GREATEST(0, floor(extract(epoch FROM now() - "startedAt") * 1000))::int
              WHERE "id" = ${row.currentRunId}::uuid AND "status" = 'running'`;
              recoveredAbandoned = abandoned === 1;
              if (recoveredAbandoned) failures += 1;
            }

            const runId = randomUUID();
            const fence = Number(row.fence) + 1;
            const attempt = failures + 1;
            await tx.$executeRaw`
            INSERT INTO "JobRun" ("id", "jobName", "fence", "workerId", "attempt", "status", "startedAt")
            VALUES (${runId}::uuid, ${name}, ${fence}::int, ${workerId}::uuid, ${attempt}::int,
                    'running', now())`;
            const abandonedFields = recoveredAbandoned
              ? Prisma.sql`, "lastStatus" = 'abandoned', "lastFinishedAt" = now(),
                "lastFailedAt" = now(), "lastErrorCode" = 'LEASE_EXPIRED',
                "consecutiveFailures" = ${failures}::int`
              : Prisma.empty;
            await tx.$executeRaw`
            UPDATE "JobSchedule"
            SET "fence" = ${fence}::int, "leaseOwner" = ${workerId}::uuid,
                "leaseExpiresAt" = now() + ${ms(leaseMs)}::int * interval '1 millisecond',
                "currentRunId" = ${runId}::uuid, "lastStartedAt" = now() ${abandonedFields}
            WHERE "name" = ${name}`;
            return { kind: 'claimed', runId, fence, attempt, recoveredAbandoned };
          },
          TRANSACTION_OPTIONS,
        ),
      );
    },

    async heartbeat({ name, fence, workerId, leaseMs }) {
      // Fenced, and never revives an expired lease: once it has expired, another claim may
      // already be running the job, so the holder must stop rather than carry on.
      // Interactive rather than a batch: transaction characteristics (the SET LOCAL timeouts)
      // need one, and a batch can't carry them.
      const extended = await runTransaction(
        db,
        (tx) => tx.$executeRaw`
          UPDATE "JobSchedule"
          SET "leaseExpiresAt" = statement_timestamp() + ${ms(leaseMs)}::int * interval '1 millisecond'
          WHERE "name" = ${name} AND "fence" = ${fence}::int AND "leaseOwner" = ${workerId}::uuid
            AND "leaseExpiresAt" > statement_timestamp()`,
        TRANSACTION_OPTIONS,
      );
      return extended === 1;
    },

    finish(input) {
      const errorCode = input.errorCode === null ? null : sanitizeErrorCode(input.errorCode);
      const summary = input.summary === null ? null : JSON.stringify(input.summary);
      const outcomeFields =
        input.outcome === 'succeeded'
          ? Prisma.sql`, "lastSucceededAt" = now(), "consecutiveFailures" = 0, "lastErrorCode" = NULL`
          : input.outcome === 'failed'
            ? Prisma.sql`, "lastFailedAt" = now(),
                "consecutiveFailures" = "consecutiveFailures" + 1, "lastErrorCode" = ${errorCode}`
            : Prisma.empty; // interrupted: neither a success nor a failure
      return withTransactionRetry(() =>
        runTransaction(
          db,
          async (tx): Promise<'recorded' | 'lease_lost'> => {
            // The fence check: a run whose lease was taken over writes nothing at all.
            const released = await tx.$executeRaw`
            UPDATE "JobSchedule"
            SET "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "currentRunId" = NULL,
                "lastFinishedAt" = now(), "lastStatus" = ${input.outcome},
                "nextRunAt" = now() + ${ms(input.nextRunDelayMs)}::int * interval '1 millisecond'
                ${outcomeFields}
            WHERE "name" = ${input.name} AND "fence" = ${input.fence}::int
              AND "currentRunId" = ${input.runId}::uuid`;
            if (released !== 1) return 'lease_lost';
            const recorded = await tx.$executeRaw`
            UPDATE "JobRun"
            SET "status" = ${input.outcome}, "finishedAt" = now(),
                "durationMs" = ${ms(input.durationMs)}::int, "summary" = ${summary}::jsonb,
                "errorCode" = ${errorCode}
            WHERE "id" = ${input.runId}::uuid AND "status" = 'running'`;
            // The schedule still pointed at this run, so it must be running; anything else is a
            // broken invariant: roll back rather than leave the two tables disagreeing.
            if (recorded !== 1) throw new Error('Job run state conflict');
            return 'recorded';
          },
          TRANSACTION_OPTIONS,
        ),
      );
    },

    prune({ retentionDays, batchSize }) {
      return runTransaction(
        db,
        (tx) => {
          // Finished runs only, and never a schedule's current run (its foreign key would
          // refuse the delete anyway). SKIP LOCKED: a run being finished right now is skipped.
          return tx.$executeRaw`
          DELETE FROM "JobRun" WHERE "id" IN (
            SELECT r."id" FROM "JobRun" r
            WHERE r."status" <> 'running'
              AND r."finishedAt" < statement_timestamp() - ${retentionDays}::int * interval '1 day'
              AND NOT EXISTS (SELECT 1 FROM "JobSchedule" s WHERE s."currentRunId" = r."id")
            ORDER BY r."finishedAt"
            LIMIT ${batchSize}::int
            FOR UPDATE OF r SKIP LOCKED)`;
        },
        TRANSACTION_OPTIONS,
      );
    },

    async recentRunCounts(names) {
      const rows = await db.$queryRaw<
        { jobName: string; status: string; count: number | bigint }[]
      >`
        SELECT "jobName", "status", count(*)::int AS "count" FROM "JobRun"
        WHERE "jobName" = ANY(${[...names]}::text[])
          AND "startedAt" > statement_timestamp() - interval '24 hours'
        GROUP BY "jobName", "status"`;
      return rows.map((r) => ({ jobName: r.jobName, status: r.status, count: Number(r.count) }));
    },
  });
}

async function databaseNow(db: Pick<Database, '$queryRaw'>): Promise<Date> {
  const rows = await db.$queryRaw<{ now: unknown }[]>`
    SELECT ${EPOCH_MS('statement_timestamp()')} AS "now"`;
  return fromEpochMs(rows[0]?.now);
}
