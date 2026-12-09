import { randomUUID } from 'node:crypto';
import { databaseUnavailableCode } from '@pulsedesk/db';
import type { Logger } from '../logger.ts';
import { settleWithin, type PeriodicRunOptions } from '../periodic-job.ts';
import { errorCodeOf } from './job-errors.ts';
import {
  sanitizeSummary,
  type ClaimResult,
  type JobStore,
  type RunOutcome,
} from './job.repository.ts';

/** What a run reports: aggregate fields (numbers/booleans are stored) and whether to log at info. */
export type JobRunReport = { fields: Record<string, unknown>; notable: boolean };

export type DurableJobDefinition = {
  /** Schedule row name, e.g. "sla-sweep" (lower case, digits and dashes). */
  name: string;
  /** For log lines, e.g. "SLA sweep". */
  label: string;
  /** null: off in this process (interval 0, or NODE_ENV=test); such a job is never claimed. */
  intervalMs: number | null;
  /** The job body. It must check `shouldStop()` before every batch and every unit of work. */
  run(options: PeriodicRunOptions): Promise<JobRunReport>;
};

export type JobTiming = {
  leaseMs: number;
  heartbeatMs: number;
  /** A run stops itself once this close to its lease's expiry, counted from the last confirmed heartbeat send. */
  safetyMarginMs: number;
  /** The longest the scheduler sleeps between ticks. */
  maxTickMs: number;
  minTickMs: number;
  /** Retry delay after the first failure; doubles per consecutive failure, capped at the interval. */
  failureBaseMs: number;
  /** A handler still alive this long after its deadline is reported stuck. */
  stuckAfterMs: number;
  /** Delay before the next tick after a tick's own read failed. */
  tickRetryMs: number;
};

/**
 * The timing derived from the lease (docs/architecture/background-jobs.md, "Timing"): a
 * heartbeat every lease/8 (15 s of 120 s), and a run stops itself max(45 s, 3/8 of the lease)
 * before its lease could expire (75 s after the last confirmed heartbeat send by default).
 */
export function jobTiming(leaseSeconds: number): JobTiming {
  const leaseMs = leaseSeconds * 1000;
  return {
    leaseMs,
    heartbeatMs: Math.round(leaseMs / 8),
    safetyMarginMs: Math.max(45_000, Math.round((leaseMs * 3) / 8)),
    maxTickMs: 60_000,
    minTickMs: 1_000,
    failureBaseMs: 30_000,
    stuckAfterMs: 2 * leaseMs,
    tickRetryMs: 15_000,
  };
}

/**
 * The delay before retrying after `consecutiveFailures` failures in a row: base × 2^(n−1),
 * ±10 % jitter, never longer than the job's normal interval and never under a second.
 */
export function failureBackoffMs(
  consecutiveFailures: number,
  intervalMs: number,
  random: () => number = Math.random,
  baseMs = 30_000,
): number {
  const exponent = Math.min(Math.max(consecutiveFailures, 1) - 1, 20);
  const jittered = Math.min(intervalMs, baseMs * 2 ** exponent) * (0.9 + 0.2 * random());
  return Math.max(1_000, Math.round(Math.min(jittered, intervalMs)));
}

/** A new schedule row's first run: soon after startup, but not before the first interval ends. */
export function firstRunDelayMs(intervalMs: number): number {
  return Math.min(intervalMs, 30_000);
}

export type LocalJobState = { running: boolean; stuck: boolean };

export type JobRunner = {
  readonly workerId: string;
  start(): void;
  /** Synchronous: no new tick, claim, batch or unit of work starts after this. */
  beginStop(): void;
  /** beginStop(), then waits (within `budgetMs`) for the tick and every handler to finish. */
  stop(options?: { budgetMs?: number }): Promise<void>;
  /** Per job, what this process knows: is a handler running here, is it stuck. */
  localState(name: string): LocalJobState;
  /** The code of the last failed tick read, or null after a successful one. */
  lastTickErrorCode(): string | null;
};

type StopReason = 'shutdown' | 'lease_lost' | 'deadline';

type Handler = {
  fence: number;
  /** Monotonic ms when the last confirmed heartbeat (or the claim) was sent. */
  lastConfirmedSend: number;
  stopReason: StopReason | undefined;
  bodyDone: boolean;
  stuck: boolean;
  done: Promise<void>;
};

/**
 * Runs durable jobs in this process (docs/architecture/background-jobs.md, "Runner"):
 *
 * - ticks are single-flight, chained with setTimeout (never setInterval); a wake-up that
 *   arrives during a tick sets a flag and runs one more tick afterwards;
 * - a tick reads the schedules once, then claims every due job in parallel
 *   (Promise.allSettled); it never waits for job bodies, so a slow job delays no other;
 * - one handler per job per process: a job with a live local handler is never claimed again
 *   here, even if its lease expired (the database lease is what keeps other instances out);
 * - a handler heartbeats every `heartbeatMs` (one heartbeat at a time), and its job stops
 *   before its next batch or unit of work once the lease is lost, its local deadline passes
 *   (sticky: a late heartbeat never resumes it) or shutdown begins;
 * - outcomes are recorded fenced: a run that lost its lease writes nothing;
 * - every promise is caught: an unhandled rejection would shut the whole API down.
 */
export function createJobRunner({
  store,
  definitions,
  logger,
  timing,
  workerId = randomUUID(),
  monotonicNow = () => performance.now(),
  random = Math.random,
  initialDelayMs = 1_000,
}: {
  store: JobStore;
  definitions: readonly DurableJobDefinition[];
  logger: Logger;
  timing: JobTiming;
  workerId?: string;
  monotonicNow?: () => number;
  random?: () => number;
  initialDelayMs?: number;
}): JobRunner {
  const enabled = definitions.filter((d) => d.intervalMs !== null);
  const active = new Map<string, Handler>();
  let started = false;
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerDueAt = Infinity;
  let tick: Promise<void> | undefined;
  let rerunRequested = false;
  let tickErrorCode: string | null = null;

  const deadlineOf = (h: Handler) => h.lastConfirmedSend + timing.leaseMs - timing.safetyMarginMs;

  /** Wakes the scheduler in `delayMs`, unless an earlier wake-up is already set. */
  function wakeIn(delayMs: number): void {
    if (stopping) return;
    const dueAt = monotonicNow() + Math.max(0, delayMs);
    if (timer !== undefined && timerDueAt <= dueAt) return;
    if (timer !== undefined) clearTimeout(timer);
    timerDueAt = dueAt;
    timer = setTimeout(
      () => {
        timer = undefined;
        timerDueAt = Infinity;
        runTick();
      },
      Math.max(0, delayMs),
    );
    timer.unref();
  }

  function runTick(): void {
    if (stopping) return;
    if (tick !== undefined) {
      rerunRequested = true; // never a second concurrent tick
      return;
    }
    let nextDelay = timing.maxTickMs;
    tick = tickOnce()
      .then((delay) => {
        nextDelay = delay;
      })
      .catch((error: unknown) => {
        tickErrorCode = errorCodeOf(error);
        logger.error({ errorCode: tickErrorCode }, 'job.tick_failed');
        nextDelay = timing.tickRetryMs;
      })
      .finally(() => {
        tick = undefined;
        if (stopping) return;
        if (rerunRequested) {
          rerunRequested = false;
          wakeIn(0);
        } else {
          wakeIn(nextDelay);
        }
      });
  }

  async function tickOnce(): Promise<number> {
    checkStuck();
    const idle = enabled.filter((d) => !active.has(d.name));
    if (idle.length === 0) return timing.maxTickMs;

    let snapshot;
    try {
      snapshot = await store.readSchedules(idle.map((d) => d.name));
      tickErrorCode = null;
    } catch (error) {
      tickErrorCode = errorCodeOf(error);
      const level = databaseUnavailableCode(error) !== undefined ? 'warn' : 'error';
      logger[level]({ errorCode: tickErrorCode }, 'job.tick_failed');
      return timing.tickRetryMs;
    }

    const now = snapshot.now.getTime();
    let next = timing.maxTickMs;
    const due: DurableJobDefinition[] = [];
    const missing: DurableJobDefinition[] = [];
    for (const definition of idle) {
      const row = snapshot.schedules.find((s) => s.name === definition.name);
      if (!row) {
        missing.push(definition);
        continue;
      }
      const leaseUntil = row.leaseExpiresAt?.getTime() ?? null;
      if (leaseUntil !== null && leaseUntil > now) {
        next = Math.min(next, leaseUntil - now); // held elsewhere (or by a crashed process)
      } else if (row.nextRunAt.getTime() <= now) {
        due.push(definition);
      } else {
        next = Math.min(next, row.nextRunAt.getTime() - now);
      }
    }
    if (missing.length > 0) {
      // A schedule row deleted by hand: recreate it (idempotent) and look again next tick.
      logger.warn({ jobNames: missing.map((d) => d.name) }, 'job.schedule_missing');
      await store
        .seed(missing.map((d) => ({ name: d.name, firstRunDelayMs: 0 })))
        .catch((error: unknown) => {
          logger.error({ errorCode: errorCodeOf(error) }, 'job.seed_failed');
        });
      next = Math.min(next, timing.minTickMs);
    }
    if (stopping) return next;
    await Promise.allSettled(due.map((definition) => claimAndStart(definition)));
    return Math.min(Math.max(next, timing.minTickMs), timing.maxTickMs);
  }

  async function claimAndStart(definition: DurableJobDefinition): Promise<void> {
    const sentAt = monotonicNow();
    let claim: ClaimResult;
    try {
      claim = await store.claim({ name: definition.name, workerId, leaseMs: timing.leaseMs });
    } catch (error) {
      const errorCode = errorCodeOf(error);
      logger.error({ jobName: definition.name, errorCode }, 'job.claim_failed');
      return;
    }
    if (claim.kind !== 'claimed') {
      logger.debug({ jobName: definition.name, result: claim.kind }, 'job.not_claimed');
      return;
    }
    if (claim.recoveredAbandoned) {
      logger.warn({ jobName: definition.name, fence: claim.fence }, 'job.abandoned_recovered');
    }
    logger.debug(
      { jobName: definition.name, fence: claim.fence, attempt: claim.attempt },
      'job.claimed',
    );
    if (stopping) {
      // The claim committed after shutdown began: release it without running anything.
      await record(definition, claim, 'interrupted', { durationMs: 0, report: null });
      logger.info({ jobName: definition.name, reason: 'shutdown' }, 'job.interrupted');
      return;
    }
    startHandler(definition, claim, sentAt);
  }

  function startHandler(
    definition: DurableJobDefinition,
    claim: Extract<ClaimResult, { kind: 'claimed' }>,
    claimSentAt: number,
  ): void {
    const handler: Handler = {
      fence: claim.fence,
      lastConfirmedSend: claimSentAt,
      stopReason: undefined,
      bodyDone: false,
      stuck: false,
      done: Promise.resolve(),
    };
    active.set(definition.name, handler);
    handler.done = runHandler(definition, claim, handler)
      .catch((error: unknown) => {
        logger.error(
          { jobName: definition.name, errorCode: errorCodeOf(error) },
          'job.handler_crashed',
        );
      })
      .finally(() => {
        if (active.get(definition.name) === handler) active.delete(definition.name);
      });
  }

  async function runHandler(
    definition: DurableJobDefinition,
    claim: Extract<ClaimResult, { kind: 'claimed' }>,
    handler: Handler,
  ): Promise<void> {
    const intervalMs = definition.intervalMs ?? timing.maxTickMs;
    const startedAt = monotonicNow();
    let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
    let heartbeatInFlight = false;

    const shouldStop = (): boolean => {
      if (handler.stopReason !== undefined) return true;
      if (stopping) {
        handler.stopReason = 'shutdown';
        return true;
      }
      if (monotonicNow() >= deadlineOf(handler)) {
        // Sticky: once past the local deadline the run ends, even if a late heartbeat succeeds.
        handler.stopReason = 'deadline';
        logger.warn({ jobName: definition.name }, 'job.lease_deadline');
        return true;
      }
      return false;
    };

    const scheduleHeartbeat = (): void => {
      heartbeatTimer = setTimeout(beat, timing.heartbeatMs);
      heartbeatTimer.unref();
    };
    function beat(): void {
      heartbeatTimer = undefined;
      if (handler.bodyDone || heartbeatInFlight) return;
      if (handler.stopReason === 'lease_lost' || handler.stopReason === 'deadline') return;
      heartbeatInFlight = true;
      const sentAt = monotonicNow();
      store
        .heartbeat({
          name: definition.name,
          fence: handler.fence,
          workerId,
          leaseMs: timing.leaseMs,
        })
        .then(
          (extended) => {
            if (handler.bodyDone) return;
            if (extended) {
              if (handler.stopReason !== 'deadline') {
                handler.lastConfirmedSend = Math.max(handler.lastConfirmedSend, sentAt);
              }
            } else if (handler.stopReason !== 'lease_lost') {
              handler.stopReason = 'lease_lost';
              logger.warn({ jobName: definition.name, phase: 'heartbeat' }, 'job.lease_lost');
            }
          },
          (error: unknown) => {
            // Unconfirmed, not lost: the deadline (from the last confirmed send) decides.
            logger.warn(
              { jobName: definition.name, errorCode: errorCodeOf(error) },
              'job.heartbeat_failed',
            );
          },
        )
        .finally(() => {
          heartbeatInFlight = false;
          if (!handler.bodyDone) scheduleHeartbeat();
        });
    }
    scheduleHeartbeat();

    let outcome: RunOutcome;
    let report: JobRunReport | null = null;
    let errorCode: string | null = null;
    try {
      report = await definition.run({ shouldStop });
      outcome = handler.stopReason === undefined ? 'succeeded' : 'interrupted';
    } catch (error) {
      outcome = 'failed';
      errorCode = errorCodeOf(error);
      const level = databaseUnavailableCode(error) !== undefined ? 'warn' : 'error';
      logger[level]({ jobName: definition.name, attempt: claim.attempt, errorCode }, 'job.failed');
    } finally {
      handler.bodyDone = true;
      if (heartbeatTimer !== undefined) clearTimeout(heartbeatTimer);
    }

    const durationMs = Math.round(monotonicNow() - startedAt);
    await record(definition, claim, outcome, { durationMs, report, errorCode });

    if (outcome === 'succeeded') {
      const fields = { jobName: definition.name, durationMs, ...(report?.fields ?? {}) };
      if (report?.notable) logger.info(fields, 'job.finished');
      else logger.debug(fields, 'job.finished');
    } else if (outcome === 'interrupted') {
      logger.info({ jobName: definition.name, reason: handler.stopReason }, 'job.interrupted');
    }

    const nextDelay =
      outcome === 'succeeded'
        ? intervalMs
        : outcome === 'failed'
          ? failureBackoffMs(claim.attempt, intervalMs, random, timing.failureBaseMs)
          : 0;
    wakeIn(nextDelay);
  }

  /** Records a run's outcome, fenced. Never throws: a failure leaves the lease to expire. */
  async function record(
    definition: DurableJobDefinition,
    claim: Extract<ClaimResult, { kind: 'claimed' }>,
    outcome: RunOutcome,
    {
      durationMs,
      report,
      errorCode = null,
    }: { durationMs: number; report: JobRunReport | null; errorCode?: string | null },
  ): Promise<void> {
    const intervalMs = definition.intervalMs ?? timing.maxTickMs;
    try {
      const result = await store.finish({
        name: definition.name,
        fence: claim.fence,
        runId: claim.runId,
        outcome,
        nextRunDelayMs:
          outcome === 'succeeded'
            ? intervalMs
            : outcome === 'failed'
              ? failureBackoffMs(claim.attempt, intervalMs, random, timing.failureBaseMs)
              : 0,
        durationMs,
        summary: sanitizeSummary(report?.fields),
        errorCode,
      });
      if (result === 'lease_lost') {
        // A newer claim took over: this run's outcome is not recorded anywhere.
        logger.warn({ jobName: definition.name, phase: 'finish', outcome }, 'job.lease_lost');
      }
    } catch (error) {
      logger.error(
        { jobName: definition.name, outcome, errorCode: errorCodeOf(error) },
        'job.finish_failed',
      );
    }
  }

  function checkStuck(): void {
    const now = monotonicNow();
    for (const [name, handler] of active) {
      if (handler.stuck) continue;
      const overdueMs = now - deadlineOf(handler);
      if (overdueMs > timing.stuckAfterMs) {
        handler.stuck = true;
        // Alert only: the handler is neither reclaimed here nor is the process restarted.
        logger.error({ jobName: name, overdueMs: Math.round(overdueMs) }, 'job.handler_stuck');
      }
    }
  }

  function beginStop(): void {
    stopping = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    timerDueAt = Infinity;
  }

  return {
    workerId,
    start() {
      if (started || stopping || enabled.length === 0) return;
      started = true;
      wakeIn(initialDelayMs + Math.round(random() * 1_000));
    },
    beginStop,
    async stop({ budgetMs } = {}) {
      beginStop();
      const everything = (async () => {
        await tick;
        await Promise.allSettled([...active.values()].map((h) => h.done));
      })();
      if (!(await settleWithin(everything, budgetMs))) {
        const names = [...active.keys()];
        if (names.length === 0) logger.warn({ budgetMs, phase: 'claim' }, 'job.shutdown_abandoned');
        for (const jobName of names) logger.warn({ jobName, budgetMs }, 'job.shutdown_abandoned');
      }
    },
    localState(name) {
      checkStuck();
      const handler = active.get(name);
      return { running: handler !== undefined, stuck: handler?.stuck ?? false };
    },
    lastTickErrorCode: () => tickErrorCode,
  };
}
