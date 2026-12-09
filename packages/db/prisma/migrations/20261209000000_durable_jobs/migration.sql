-- Durable background jobs (docs/architecture/background-jobs.md). Additive only: two new
-- tables, their indexes and constraints. No existing table, row, trigger or index changes, so
-- the API version running before this migration is unaffected, and timer mode (the default,
-- JOB_SCHEDULER=timer) never reads these tables.
--
-- 1. "JobSchedule": one row per job. When it runs next, and its lease: owner (a random worker
--    UUID), expiry, the current run, and a fencing counter that every claim increments. Only
--    the holder of the current fence may renew the lease or record the run's outcome.
-- 2. "JobRun": one row per claimed run, with its outcome, duration, aggregate counts and an
--    error code (never a message). Pruned after JOB_RUN_RETENTION_DAYS.
--
-- Invariants the database enforces (not only the application):
-- - one run per claim: UNIQUE ("jobName", "fence");
-- - at most one running run per job: a partial unique index on status = 'running';
-- - a run is finished exactly when it is no longer running (CHECK);
-- - a lease is all-or-nothing: owner, expiry and current run are set together (CHECK);
-- - the current run can't be deleted (foreign key ON DELETE RESTRICT), and retention only
--   deletes finished runs, so history pruning can never remove an active run;
-- - statuses and error codes come from fixed sets / a fixed format (CHECK, not enums, so a
--   later status needs no ALTER TYPE ... ADD VALUE, which can't run inside a transaction).
--
-- Timestamps are timestamptz: lease decisions compare them with statement_timestamp(), which
-- is then independent of the session's TimeZone.
--
-- Rolling back by hand, if ever needed (only after JOB_SCHEDULER is back to timer everywhere):
--   ALTER TABLE "JobSchedule" DROP CONSTRAINT "JobSchedule_currentRunId_fkey";
--   DROP TABLE "JobRun"; DROP TABLE "JobSchedule";
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261209000000_durable_jobs';

-- CreateTable
CREATE TABLE "JobSchedule" (
    "name" TEXT NOT NULL,
    "nextRunAt" TIMESTAMPTZ(3) NOT NULL,
    "fence" INTEGER NOT NULL DEFAULT 0,
    "leaseOwner" UUID,
    "leaseExpiresAt" TIMESTAMPTZ(3),
    "currentRunId" UUID,
    "lastStartedAt" TIMESTAMPTZ(3),
    "lastFinishedAt" TIMESTAMPTZ(3),
    "lastSucceededAt" TIMESTAMPTZ(3),
    "lastFailedAt" TIMESTAMPTZ(3),
    "lastStatus" TEXT,
    "lastErrorCode" TEXT,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "JobSchedule_pkey" PRIMARY KEY ("name"),
    CONSTRAINT "JobSchedule_name_format" CHECK ("name" ~ '^[a-z][a-z0-9-]{1,62}$'),
    CONSTRAINT "JobSchedule_lease_consistent" CHECK (
        ("leaseOwner" IS NULL) = ("leaseExpiresAt" IS NULL)
        AND ("leaseOwner" IS NULL) = ("currentRunId" IS NULL)
    ),
    CONSTRAINT "JobSchedule_last_status" CHECK (
        "lastStatus" IS NULL
        OR "lastStatus" IN ('succeeded', 'failed', 'interrupted', 'abandoned')
    ),
    CONSTRAINT "JobSchedule_fence_nonnegative" CHECK ("fence" >= 0),
    CONSTRAINT "JobSchedule_failures_nonnegative" CHECK ("consecutiveFailures" >= 0),
    CONSTRAINT "JobSchedule_error_code_format" CHECK (
        "lastErrorCode" IS NULL OR "lastErrorCode" ~ '^[A-Z0-9_]{1,64}$'
    )
);

-- CreateTable
CREATE TABLE "JobRun" (
    "id" UUID NOT NULL,
    "jobName" TEXT NOT NULL,
    "fence" INTEGER NOT NULL,
    "workerId" UUID NOT NULL,
    "attempt" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "finishedAt" TIMESTAMPTZ(3),
    "durationMs" INTEGER,
    "summary" JSONB,
    "errorCode" TEXT,

    CONSTRAINT "JobRun_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "JobRun_status" CHECK (
        "status" IN ('running', 'succeeded', 'failed', 'interrupted', 'abandoned')
    ),
    CONSTRAINT "JobRun_finished_iff_done" CHECK (("status" = 'running') = ("finishedAt" IS NULL)),
    CONSTRAINT "JobRun_fence_positive" CHECK ("fence" >= 1),
    CONSTRAINT "JobRun_attempt_positive" CHECK ("attempt" >= 1),
    CONSTRAINT "JobRun_duration_nonnegative" CHECK ("durationMs" IS NULL OR "durationMs" >= 0),
    CONSTRAINT "JobRun_summary_object" CHECK (
        "summary" IS NULL OR jsonb_typeof("summary") = 'object'
    ),
    CONSTRAINT "JobRun_error_code_format" CHECK (
        "errorCode" IS NULL OR "errorCode" ~ '^[A-Z0-9_]{1,64}$'
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "JobSchedule_currentRunId_key" ON "JobSchedule"("currentRunId");

-- CreateIndex
CREATE INDEX "JobRun_jobName_startedAt_idx" ON "JobRun"("jobName", "startedAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "JobRun_jobName_fence_key" ON "JobRun"("jobName", "fence");

-- At most one running run per job, whatever the application does (not in schema.prisma:
-- Prisma can't express partial indexes).
CREATE UNIQUE INDEX "JobRun_one_running_per_job_key" ON "JobRun"("jobName")
    WHERE "status" = 'running';

-- Retention's scan: finished runs, oldest first.
CREATE INDEX "JobRun_retention_idx" ON "JobRun"("finishedAt")
    WHERE "status" <> 'running';

-- AddForeignKey
ALTER TABLE "JobSchedule" ADD CONSTRAINT "JobSchedule_currentRunId_fkey" FOREIGN KEY ("currentRunId") REFERENCES "JobRun"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "JobRun" ADD CONSTRAINT "JobRun_jobName_fkey" FOREIGN KEY ("jobName") REFERENCES "JobSchedule"("name") ON DELETE RESTRICT ON UPDATE RESTRICT;
