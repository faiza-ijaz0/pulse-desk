import { databaseUnavailableCode, prismaErrorCode } from '@pulsedesk/db';
import type { Logger } from './logger.ts';

export type PeriodicRunOptions = {
  /** Checked by the job between units of work: a shutdown ends the run early. */
  shouldStop: () => boolean;
};

export type PeriodicJob = {
  /** Schedules the first run one interval from now; later calls do nothing. */
  start(): void;
  /**
   * Synchronous: sets the stop flag and cancels the next run, so nothing new starts. A run in
   * progress sees `shouldStop()` turn true and ends after its current unit of work.
   */
  beginStop(): void;
  /**
   * beginStop(), then waits for a run in progress, which stops at its next check. With
   * `budgetMs`, waits at most that long: a run still going is logged as
   * `job.shutdown_abandoned` and left to finish on its own (or die with the process).
   */
  stop(options?: { budgetMs?: number }): Promise<void>;
};

/**
 * Waits for `work`, at most `budgetMs` (unbounded when undefined). Resolves true when `work`
 * settled in time. Never rejects: callers only care whether waiting ended in time.
 */
export async function settleWithin(
  work: Promise<unknown>,
  budgetMs: number | undefined,
): Promise<boolean> {
  const settled = work.then(
    () => true,
    () => true,
  );
  if (budgetMs === undefined) return settled;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, budgetMs));
    timer.unref();
  });
  try {
    return await Promise.race([settled, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How often a background job runs in this process, or null when it must not: always off
 * under NODE_ENV=test (tests drive jobs directly), and off when the interval is 0.
 */
export function jobIntervalMs(nodeEnv: string, intervalSeconds: number): number | null {
  if (nodeEnv === 'test' || intervalSeconds === 0) return null;
  return intervalSeconds * 1000;
}

/**
 * Runs `run` every `intervalMs` inside this API process. The next run is scheduled only
 * after the previous one finishes, so runs of one job never overlap here; correctness across
 * processes is each job's own business (row locks), but deployments assume a single API
 * instance (docs/deployment.md). A failed run is logged and the schedule continues.
 *
 * `summarize` turns a result into aggregate log fields (never customer content) and says
 * whether the run is worth an info line; quiet runs log at debug.
 */
export function createPeriodicJob<Result>({
  label,
  intervalMs,
  run,
  summarize,
  logger,
}: {
  /** e.g. "SLA sweep": log lines read "<label> finished" / "failed" / "skipped: …". */
  label: string;
  intervalMs: number;
  run: (options: PeriodicRunOptions) => Promise<Result>;
  summarize: (result: Result) => { fields: Record<string, unknown>; notable: boolean };
  logger: Logger;
}): PeriodicJob {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let started = false;
  let stopping = false;

  async function runOnce(): Promise<void> {
    try {
      const { fields, notable } = summarize(await run({ shouldStop: () => stopping }));
      if (notable) logger.info(fields, `${label} finished`);
      else logger.debug(fields, `${label} finished`);
    } catch (error) {
      const unavailable = databaseUnavailableCode(error);
      if (unavailable !== undefined) {
        logger.warn({ errorCode: unavailable }, `${label} skipped: database unavailable`);
      } else {
        logger.error(
          { err: error, errorCode: prismaErrorCode(error) ?? 'UNHANDLED' },
          `${label} failed`,
        );
      }
    }
  }

  function scheduleNext(): void {
    if (stopping) return;
    timer = setTimeout(() => {
      timer = undefined;
      inFlight = runOnce().finally(() => {
        inFlight = undefined;
        scheduleNext();
      });
    }, intervalMs);
    // The HTTP server keeps the process alive; a pending job alone never should.
    timer.unref();
  }

  function beginStop(): void {
    stopping = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  return {
    start() {
      if (started || stopping) return;
      started = true;
      scheduleNext();
    },
    beginStop,
    async stop({ budgetMs }: { budgetMs?: number } = {}) {
      beginStop();
      if (inFlight === undefined) return;
      if (!(await settleWithin(inFlight, budgetMs))) {
        logger.warn({ job: label, budgetMs }, 'job.shutdown_abandoned');
      }
    },
  };
}
