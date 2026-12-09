# Background jobs: timer and durable scheduling

PulseDesk runs three recurring jobs inside the API process:

| Job                 | Name                | Default interval | Work                                                            |
| ------------------- | ------------------- | ---------------- | --------------------------------------------------------------- |
| SLA breach sweep    | `sla-sweep`         | 60 s             | Records first-response and resolution breaches                  |
| Auto-close sweep    | `auto-close`        | 300 s            | Closes quiet `SOLVED` tickets for organizations that enabled it |
| Session cleanup     | `session-cleanup`   | 3600 s           | Deletes sessions ended more than `SESSION_RETENTION_DAYS` ago   |
| Job-run retention\* | `job-run-retention` | 1 day (fixed)    | Prunes old `JobRun` history                                     |

\* Durable mode only.

The work itself is the same in both scheduler modes:

- Each job reads bounded batches.
- Each ticket is processed in its own transaction, under a `FOR UPDATE SKIP LOCKED` row lock.
- Its writes are conditional (`…BreachedAt IS NULL`, `status = 'SOLVED'`).
- A unique index allows one breach event per ticket and target.

Repeating a run, or running two concurrently, therefore never duplicates an effect. That per-ticket idempotency is the
correctness guarantee; the scheduler only decides **who runs when**.

## Modes (`JOB_SCHEDULER`)

| Mode                   | When                                                   | What runs                                   |
| ---------------------- | ------------------------------------------------------ | ------------------------------------------- |
| `timer`                | `JOB_SCHEDULER=timer` (the default)                    | In-process timers (`lib/periodic-job.ts`)   |
| `durable`              | `JOB_SCHEDULER=durable`, tables probed and usable      | PostgreSQL leases (`lib/jobs/`)             |
| `durable-initializing` | durable requested, database unreachable at startup     | Nothing yet; retries 5 s → doubling → 60 s  |
| `durable-fallback`     | durable requested, tables unusable (reason code below) | The timers, visibly, until the next restart |

Fallback reason codes:

| Reason              | Cause                                                                        |
| ------------------- | ---------------------------------------------------------------------------- |
| `TABLES_MISSING`    | `JobSchedule` / `JobRun` don't exist (migration not applied); SQLSTATE 42P01 |
| `SCHEMA_MISMATCH`   | A column, constraint or index the code relies on is missing; 42703 / 42804   |
| `PERMISSION_DENIED` | The database role can't read or write the tables; 42501                      |
| `INIT_FAILED`       | Any other startup error                                                      |

`DATABASE_UNAVAILABLE` is _not_ a fallback. A database outage at startup keeps the scheduler in `durable-initializing`:

- No job runs meanwhile. Timer runs would fail in the same way.
- The scheduler logs `warn` lines.
- After 10 minutes it escalates to `error`, at most once every 10 minutes.
- When the database answers, durable mode starts.

A fallback is logged as `job.scheduler_fallback` at `error` level, both at startup and again hourly. The log carries:

- `requestedMode`, `activeMode` and `reason`;
- the SQLSTATE or Prisma code;
- **never** the database's message.

Once durable mode has started, runtime errors (claim, heartbeat, finish, tick) stay **durable failures**. They are logged with codes, counted, backed off and visible in the status endpoint. The scheduler never switches to timers on its own. None of this affects `/health` or `/health/ready`: readiness is about serving requests, and Railway's health check uses `/health`.

`SESSION_CLEANUP_INTERVAL_SECONDS=0` (production's setting) means the session cleanup is never claimed, in either mode.

## Durable mode

### Tables

Migration `20261209000000_durable_jobs` adds two tables and nothing else.

- **`JobSchedule`**, one row per job:
  - `nextRunAt`;
  - the lease: `leaseOwner` (a random worker UUID per process, never a host name or address), `leaseExpiresAt` and `currentRunId`;
  - `fence`: a counter that every claim increments;
  - the last outcome: `lastStatus`, `last*At`, `lastErrorCode`, `consecutiveFailures`.
- **`JobRun`**, one row per claimed run:
  - status: `running`, `succeeded`, `failed`, `interrupted` or `abandoned`;
  - start and finish times;
  - `durationMs`;
  - `summary`: aggregate numbers and booleans only;
  - `errorCode`.

The database itself enforces:

- one run per claim: unique (`jobName`, `fence`);
- at most one running run per job: a partial unique index;
- a run has `finishedAt` exactly when it isn't running;
- a lease is all-or-nothing;
- a schedule's current run can't be deleted (foreign key `RESTRICT`);
- statuses and error codes come from fixed sets or a fixed format.

### Claim, heartbeat, finish (`lib/jobs/job.repository.ts`)

Every decision about time uses **the database clock**: `now()` inside a transaction, `statement_timestamp()` in a single statement. All SQL is tagged-template raw SQL with bound parameters. Each transaction sets its own `statement_timeout` (5 s) and `lock_timeout` (2 s) through parameterized `set_config(…, true)`. Those settings are transaction-local, so they work through Neon's pooled connection. The design uses no advisory locks and no `LISTEN/NOTIFY`.

- **Seed:** `INSERT … ON CONFLICT (name) DO NOTHING`. Simultaneous startups create each row once, and an existing row is never overwritten.
- **Claim**, one transaction:
  1. `SELECT … FOR UPDATE SKIP LOCKED` on the job's row. A concurrent claimer simply gets nothing.
  2. Check that the job is due and its lease is free.
  3. If a previous run is still marked running, mark it `abandoned` (`LEASE_EXPIRED`).
  4. Insert the new `JobRun`.
  5. Take the lease with `fence + 1`.

  All of this commits together or not at all.

- **Heartbeat:** extends the lease only if the fence and owner still match **and the lease hasn't expired**. An expired lease is never revived.
- **Finish**, one transaction:
  1. Release the lease and record the outcome, `WHERE fence = mine AND currentRunId = my run`.
  2. Then mark the `JobRun`.

  If the fence moved on, nothing is written (`lease_lost`).

### Runner (`lib/jobs/job-runner.ts`)

- **Ticks:** single-flight, chained with `setTimeout` (never `setInterval`). A wake-up during a tick sets a flag and runs one more tick afterwards.
- **What a tick does:** it reads all schedules in one query, then claims every due job in parallel (`Promise.allSettled`). It doesn't wait for job bodies, so a slow job never delays another.
- **One handler per job per process:** a job whose local handler is still alive is never claimed again here, even after its lease expired. The database lease is what keeps _other_ instances out.
- **Stop checks:** job bodies check `shouldStop()` before every batch and every ticket. It becomes true when:
  - shutdown begins;
  - a heartbeat finds the lease lost;
  - or the **local deadline** passes. Once past the deadline, the run ends even if a late heartbeat succeeds.
- **Outcomes:**
  - **succeeded:** the next run is due after the interval;
  - **failed:** retry after `min(interval, 30 s × 2^(n−1))` with ±10 % jitter;
  - **interrupted:** released with `nextRunAt = now`, so the job resumes promptly.
- **Stuck handlers:** a handler still alive more than twice the lease after its deadline is logged once as `job.handler_stuck` and shown as `stuck: true`. This is alert-only: it is neither reclaimed in-process nor is the process restarted.
- **No unhandled rejections:** every promise is caught. An unhandled rejection would shut the whole API down (`lib/lifecycle.ts`).

### Timing (`JOB_LEASE_SECONDS`, default 120)

| Setting           | Value                                   | Why                                                                          |
| ----------------- | --------------------------------------- | ---------------------------------------------------------------------------- |
| Lease             | 120 s (90–600)                          | Recovery after a crash takes at most about 3 minutes                         |
| Heartbeat         | lease ÷ 8 = 15 s, one at a time         | Four chances to renew (15, 30, 45, 60 s) before the run stops itself at 75 s |
| Local deadline    | lease − max(45 s, 3/8 lease) = **75 s** | Counted from the last confirmed heartbeat _send_                             |
| Stuck after       | 2 × lease past the deadline             | Alert threshold                                                              |
| Longest tick wait | 60 s                                    | No more database traffic than the timer-mode SLA sweep                       |

**Proven guarantees.** These come from the database or from code structure, and don't depend on timing:

1. At most one running run per job, and one run per claim.
2. A stale holder can't record an outcome or overwrite a newer run. The fence is checked in the `WHERE` clause, and the claim and the finish both lock the schedule row.
3. An expired lease is never extended.
4. Overlapping sweeps produce no duplicate effects (per-ticket idempotency, above).
5. A run starts no batch or ticket after it has _detected_ a lost lease, its deadline or shutdown.
6. The local deadline falls at least 45 s before the database's expiry. The worker measures from the send time; the database computes the expiry at execution time, which is later.

**Assumptions, not guaranteed:**

- A ticket finishes within the 45 s margin. It normally takes milliseconds, and about 21 s at worst under Prisma's timeouts.
- Timers fire roughly on time.

A frozen event loop or a hung TCP connection breaks both assumptions. When that happens, a ticket transaction that had already started may commit after the lease passed to another instance. Guarantee 4 makes that harmless. The global pool's connection and query timeouts are a separate, deferred change.

## Shutdown (`lib/lifecycle.ts`), both modes

1. **On `SIGTERM` / `SIGINT`:** synchronously set every job's stop flag (`beginStop()`) and cancel pending ticks. No tick, claim, batch or ticket starts after this.
2. **Drain and stop in parallel:** the HTTP drain (sockets force-closed after `SHUTDOWN_TIMEOUT_MS`) runs alongside the job stop, which has a budget of `SHUTDOWN_TIMEOUT_MS − 2 s` (8 s by default).
   - A running job finishes its current ticket. In durable mode it then records `interrupted` and releases its lease, in one transaction.
   - A claim that commits after shutdown began is released without running anything.
   - If the budget runs out, `job.shutdown_abandoned` is logged (job name only) and the lease is left to expire.
3. **Disconnect:** `db.$disconnect()`.
4. **Hard-exit backstop:** whatever is still pending, `exit(1)` at `SHUTDOWN_TIMEOUT_MS + 5 s`.

**The graceful path is best effort.** Railway's documented default grace period between `SIGTERM` and `SIGKILL` is **0 seconds**. PulseDesk has `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=16` saved, which applies from the deployment after it was set (see `docs/deployment.md`). If the process is killed outright, the next claim after the lease expires marks the run `abandoned` and runs the job again. That lease-expiry recovery is the correctness guarantee.

| Crash point                       | Result                                                                           |
| --------------------------------- | -------------------------------------------------------------------------------- |
| During the claim transaction      | Rolled back: no lease, no run                                                    |
| After the claim, before finishing | The lease expires; the next claim marks the run `abandoned` and starts a new one |
| During the finish transaction     | Rolled back; the lease expires as above. The job is safe to repeat.              |
| During a graceful shutdown        | `interrupted` and released, or, if killed first, as above                        |

## Database time for the sweeps (both modes)

The SLA and auto-close sweeps read "now" once per run from PostgreSQL's `statement_timestamp()` (`lib/db-time.ts`), and it is compared with the UTC `timestamp(3)` columns through `utcTimestamp()` as before. Instances therefore never disagree about what is due.

**Instants cross to JavaScript as epoch milliseconds, never as `timestamptz` values.** `@prisma/adapter-pg` 7.10.1 drops the offset PostgreSQL sends with a `timestamptz` and labels the session-local time as UTC, so a raw `timestamptz` read is off by the session TimeZone's offset unless that zone is UTC. The local development server runs Asia/Shanghai, and the integration suite caught an 8-hour error there. `db-time.ts` (`fromEpochMs`) and the job repository (`EPOCH_MS`) therefore select `floor(extract(epoch FROM …) * 1000)::float8`, which is absolute whatever the TimeZone. Comparisons inside SQL were never affected. Any new raw read of a `timestamptz` must follow the same rule.

Still on the application clock (out of scope):

- the timestamps that ticket requests write;
- the SLA pause gate;
- session validity;
- session cleanup, whose cutoffs are days in the past.

## Status: `GET /api/v1/ops/jobs`

Only signed-in users listed in **`OPS_USER_IDS`** can read it (comma-separated UUIDs, at most 5). That list is independent of `PROXY_DIAGNOSTIC_USER_IDS`. Everyone else gets the standard 404, and responses are sent with `Cache-Control: no-store`.

**The report contains:**

- `requestedMode`, `activeMode`, `reason`, `since`;
- `stateAvailable` and `stateErrorCode`, which say whether the durable state could be read just now;
- `tickErrorCode`;
- for each job:
  - `enabled` and `intervalSeconds`;
  - `running` and `stuck`;
  - `nextRunAt`, `overdue` and `leaseHeld`;
  - the last status, start, finish, success and failure times;
  - `lastErrorCode` and `consecutiveFailures`;
  - `runsLast24h` by status.

It never contains ticket, organization, user, run or worker IDs, SQL, or error messages.

## Log events

Every event carries `jobName` (where it applies) and codes only. The events:

`job.scheduler_started`, `job.scheduler_fallback`, `job.scheduler_initializing`, `job.claimed` (debug), `job.not_claimed` (debug), `job.finished` (info when notable, else debug), `job.failed`, `job.interrupted`, `job.lease_lost` (`phase`: `heartbeat` or `finish`), `job.lease_deadline`, `job.heartbeat_failed`, `job.abandoned_recovered`, `job.claim_failed`, `job.finish_failed`, `job.tick_failed`, `job.handler_crashed`, `job.handler_stuck`, `job.schedule_missing`, `job.seed_failed`, `job.shutdown_abandoned`.
