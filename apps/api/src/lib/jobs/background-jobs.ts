import type { Logger } from '../logger.ts';
import type { PeriodicJob } from '../periodic-job.ts';
import {
  classifyInitError,
  errorCodeOf,
  JobSchemaError,
  type SchedulerReason,
} from './job-errors.ts';
import {
  createJobRunner,
  firstRunDelayMs,
  type DurableJobDefinition,
  type JobRunner,
  type JobTiming,
} from './job-runner.ts';
import type { JobStore } from './job.repository.ts';

export type RequestedMode = 'timer' | 'durable';
export type ActiveMode = 'timer' | 'durable' | 'durable-initializing' | 'durable-fallback';

export type BackgroundJobDefinition = DurableJobDefinition & {
  /** Runs only under the durable scheduler (e.g. its own history retention). */
  durableOnly?: boolean;
};

export type SchedulerState = {
  requestedMode: RequestedMode;
  activeMode: ActiveMode;
  /** Why durable scheduling isn't active (null when it is, or wasn't requested). */
  reason: SchedulerReason | null;
  /** When activeMode or reason last changed (ISO): e.g. since when the database is unavailable. */
  since: string;
};

export type JobStatus = {
  name: string;
  enabled: boolean;
  intervalSeconds: number | null;
  /** A handler for it is running in this process. */
  running: boolean;
  /** That handler is past its deadline by more than twice the lease (alert only). */
  stuck: boolean;
  // Durable state; null unless the durable scheduler is active and its tables were readable.
  nextRunAt: string | null;
  overdue: boolean | null;
  leaseHeld: boolean | null;
  lastStatus: string | null;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastSucceededAt: string | null;
  lastFailedAt: string | null;
  lastErrorCode: string | null;
  consecutiveFailures: number | null;
  /** Runs started in the last 24 hours, by status. */
  runsLast24h: Record<string, number> | null;
};

export type JobsStatusReport = SchedulerState & {
  /** false when the durable state couldn't be read just now (the error code says why). */
  stateAvailable: boolean;
  stateErrorCode: string | null;
  /** The last scheduler tick's read failure code, or null. */
  tickErrorCode: string | null;
  jobs: JobStatus[];
};

export type BackgroundJobs = {
  start(): void;
  /** Synchronous: nothing new starts after this (no tick, claim, batch or init retry). */
  beginStop(): void;
  stop(options?: { budgetMs?: number }): Promise<void>;
  state(): SchedulerState;
  report(): Promise<JobsStatusReport>;
};

export const INIT_RETRY_FIRST_MS = 5_000;
export const INIT_RETRY_MAX_MS = 60_000;
/** While durable scheduling stays unavailable at startup, escalate to error level after this. */
export const INIT_ESCALATE_AFTER_MS = 10 * 60_000;
/** A fallback is logged again at most this often, so it can't scroll away unnoticed. */
export const FALLBACK_REMINDER_MS = 60 * 60_000;

/**
 * Chooses and runs the scheduler (docs/architecture/background-jobs.md, "Modes"):
 *
 * - `timer` (default): the in-process timers, exactly as before; the job tables are never read.
 * - `durable`: probe the tables, seed the schedule rows, then run the lease-based runner.
 *   - database unreachable at startup → `durable-initializing`: retry from 5 s, doubling to
 *     60 s; no job runs meanwhile (timer runs would fail the same way);
 *   - tables missing (TABLES_MISSING), schema mismatch (SCHEMA_MISMATCH), permission denied
 *     (PERMISSION_DENIED) or any other startup error (INIT_FAILED) → `durable-fallback`: the
 *     timers run instead, with an error log now and at most hourly after, until a restart;
 *   - once started, runtime errors stay durable failures (logged, counted, backed off): the
 *     scheduler never switches to timers while running.
 * Log lines carry fixed reason codes and SQLSTATE / Prisma codes, never error messages. None
 * of this changes the API's readiness: /health/ready is about serving requests.
 */
export function createBackgroundJobs({
  requestedMode,
  definitions,
  timerJobs,
  store,
  timing,
  logger,
  now = () => new Date(),
  monotonicNow = () => performance.now(),
  createRunner = createJobRunner,
}: {
  requestedMode: RequestedMode;
  definitions: readonly BackgroundJobDefinition[];
  /** The timer-mode jobs (already constructed, not started). */
  timerJobs: readonly PeriodicJob[];
  store: JobStore;
  timing: JobTiming;
  logger: Logger;
  now?: () => Date;
  monotonicNow?: () => number;
  createRunner?: typeof createJobRunner;
}): BackgroundJobs {
  let activeMode: ActiveMode = requestedMode === 'timer' ? 'timer' : 'durable-initializing';
  let reason: SchedulerReason | null = null;
  let since = now();
  let started = false;
  let stopping = false;
  let timersStarted = false;
  let runner: JobRunner | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let reminder: ReturnType<typeof setInterval> | undefined;
  let initAttempts = 0;
  let unavailableSince: number | undefined;
  let lastEscalation: number | undefined;

  const durableDefinitions = definitions;
  const enabledDurable = durableDefinitions.flatMap((d) =>
    d.intervalMs === null ? [] : [{ name: d.name, intervalMs: d.intervalMs }],
  );
  // A function, not the variable: shutdown can flip it while an await is pending.
  const isStopping = () => stopping;

  function setMode(mode: ActiveMode, why: SchedulerReason | null): void {
    activeMode = mode;
    reason = why;
    since = now();
  }

  function startTimers(): void {
    if (timersStarted || stopping) return;
    timersStarted = true;
    for (const job of timerJobs) job.start();
  }

  function fallBack(why: SchedulerReason, errorCode: string | null): void {
    setMode('durable-fallback', why);
    const fields = { requestedMode, activeMode, reason: why, ...(errorCode && { errorCode }) };
    logger.error(fields, 'job.scheduler_fallback');
    startTimers();
    reminder = setInterval(() => {
      logger.error(fields, 'job.scheduler_fallback');
    }, FALLBACK_REMINDER_MS);
    reminder.unref();
  }

  async function initialize(): Promise<void> {
    retryTimer = undefined;
    if (stopping) return;
    initAttempts++;
    try {
      await store.probe();
      await store.seed(
        enabledDurable.map((d) => ({
          name: d.name,
          firstRunDelayMs: firstRunDelayMs(d.intervalMs),
        })),
      );
    } catch (error) {
      if (isStopping()) return;
      const why = classifyInitError(error);
      const errorCode = error instanceof JobSchemaError ? null : errorCodeOf(error);
      if (why !== 'DATABASE_UNAVAILABLE') {
        fallBack(why, errorCode);
        return;
      }
      const at = monotonicNow();
      unavailableSince ??= at;
      // Only on entering this state: later retries keep `since` at the first failure.
      if (reason !== 'DATABASE_UNAVAILABLE')
        setMode('durable-initializing', 'DATABASE_UNAVAILABLE');
      const delay = Math.min(INIT_RETRY_FIRST_MS * 2 ** (initAttempts - 1), INIT_RETRY_MAX_MS);
      const fields = { requestedMode, activeMode, reason, errorCode, retryInMs: delay };
      const escalate =
        at - unavailableSince >= INIT_ESCALATE_AFTER_MS &&
        (lastEscalation === undefined || at - lastEscalation >= INIT_ESCALATE_AFTER_MS);
      if (escalate) {
        lastEscalation = at;
        logger.error(fields, 'job.scheduler_initializing');
      } else {
        logger.warn(fields, 'job.scheduler_initializing');
      }
      retryTimer = setTimeout(() => void initialize(), delay);
      retryTimer.unref();
      return;
    }
    if (isStopping()) return;
    runner = createRunner({ store, definitions: durableDefinitions, logger, timing });
    setMode('durable', null);
    runner.start();
    logger.info(
      { requestedMode, activeMode, jobs: enabledDurable.map((d) => d.name) },
      'job.scheduler_started',
    );
  }

  function beginStop(): void {
    stopping = true;
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    if (reminder !== undefined) clearInterval(reminder);
    retryTimer = undefined;
    reminder = undefined;
    for (const job of timerJobs) job.beginStop();
    runner?.beginStop();
  }

  function enabledIn(definition: BackgroundJobDefinition): boolean {
    if (definition.intervalMs === null) return false;
    return activeMode === 'durable' || !definition.durableOnly;
  }

  function baseStatus(definition: BackgroundJobDefinition): JobStatus {
    const local = runner?.localState(definition.name) ?? { running: false, stuck: false };
    return {
      name: definition.name,
      enabled: enabledIn(definition),
      intervalSeconds: definition.intervalMs === null ? null : definition.intervalMs / 1000,
      running: local.running,
      stuck: local.stuck,
      nextRunAt: null,
      overdue: null,
      leaseHeld: null,
      lastStatus: null,
      lastStartedAt: null,
      lastFinishedAt: null,
      lastSucceededAt: null,
      lastFailedAt: null,
      lastErrorCode: null,
      consecutiveFailures: null,
      runsLast24h: null,
    };
  }

  return {
    start() {
      if (started || stopping) return;
      started = true;
      if (requestedMode === 'timer') {
        startTimers();
        logger.info({ requestedMode, activeMode }, 'job.scheduler_started');
        return;
      }
      void initialize().catch((error: unknown) => {
        // initialize() handles its own errors; this only guards against a bug in it.
        if (!stopping) fallBack('INIT_FAILED', errorCodeOf(error));
      });
    },
    beginStop,
    async stop({ budgetMs } = {}) {
      beginStop();
      await Promise.all([
        ...timerJobs.map((job) => job.stop({ ...(budgetMs !== undefined && { budgetMs }) })),
        runner?.stop({ ...(budgetMs !== undefined && { budgetMs }) }),
      ]);
    },
    state: () => ({ requestedMode, activeMode, reason, since: since.toISOString() }),
    async report() {
      const state = { requestedMode, activeMode, reason, since: since.toISOString() };
      const jobs = definitions.map(baseStatus);
      const base = {
        ...state,
        stateAvailable: activeMode === 'durable',
        stateErrorCode: null,
        tickErrorCode: runner?.lastTickErrorCode() ?? null,
        jobs,
      };
      if (activeMode !== 'durable') return base;

      const names = definitions.map((d) => d.name);
      const intervalOf = new Map(definitions.map((d) => [d.name, d.intervalMs ?? 0]));
      try {
        const [snapshot, counts] = await Promise.all([
          store.readSchedules(names),
          store.recentRunCounts(names),
        ]);
        const at = snapshot.now.getTime();
        for (const job of jobs) {
          const row = snapshot.schedules.find((s) => s.name === job.name);
          if (!row) continue;
          const leaseHeld = row.leaseExpiresAt !== null && row.leaseExpiresAt.getTime() > at;
          const lateBy = at - row.nextRunAt.getTime();
          const tolerance = Math.max(2 * (intervalOf.get(job.name) ?? 0), timing.leaseMs);
          const iso = (d: Date | null) => d?.toISOString() ?? null;
          Object.assign(job, {
            nextRunAt: iso(row.nextRunAt),
            overdue: job.enabled && !leaseHeld && lateBy > tolerance,
            leaseHeld,
            lastStatus: row.lastStatus,
            lastStartedAt: iso(row.lastStartedAt),
            lastFinishedAt: iso(row.lastFinishedAt),
            lastSucceededAt: iso(row.lastSucceededAt),
            lastFailedAt: iso(row.lastFailedAt),
            lastErrorCode: row.lastErrorCode,
            consecutiveFailures: row.consecutiveFailures,
            runsLast24h: Object.fromEntries(
              counts.filter((c) => c.jobName === job.name).map((c) => [c.status, c.count]),
            ),
          });
        }
        return base;
      } catch (error) {
        return { ...base, stateAvailable: false, stateErrorCode: errorCodeOf(error) };
      }
    },
  };
}
