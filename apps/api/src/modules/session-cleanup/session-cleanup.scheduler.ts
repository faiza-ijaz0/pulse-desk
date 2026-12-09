import type { Env } from '../../config/env.ts';
import {
  createPeriodicJob,
  jobIntervalMs,
  type PeriodicJob,
  type PeriodicRunOptions,
} from '../../lib/periodic-job.ts';
import type { Logger } from '../../lib/logger.ts';
import type { SessionCleanupResult } from './session-cleanup.service.ts';

/**
 * How often this process cleans up sessions, or null when it must not: always off under
 * NODE_ENV=test (tests drive the cleanup directly), and off when
 * SESSION_CLEANUP_INTERVAL_SECONDS is 0.
 */
export function sessionCleanupIntervalMs(
  env: Pick<Env, 'NODE_ENV' | 'SESSION_CLEANUP_INTERVAL_SECONDS'>,
): number | null {
  return jobIntervalMs(env.NODE_ENV, env.SESSION_CLEANUP_INTERVAL_SECONDS);
}

/** The session cleanup on a timer (lib/periodic-job.ts: no overlap, graceful stop). */
export function createSessionCleanupScheduler({
  intervalMs,
  cleanup,
  logger,
}: {
  intervalMs: number;
  cleanup: (options: PeriodicRunOptions) => Promise<SessionCleanupResult>;
  logger: Logger;
}): PeriodicJob {
  return createPeriodicJob({
    label: 'Session cleanup',
    intervalMs,
    run: cleanup,
    logger,
    summarize: summarizeSessionCleanup,
  });
}

/** Aggregate log fields for a run (counts only: no session IDs or users), and whether it's notable. */
export function summarizeSessionCleanup(result: SessionCleanupResult): {
  fields: Record<string, number | boolean>;
  notable: boolean;
} {
  return {
    fields: {
      deleted: result.deleted,
      batches: result.batches,
      truncated: result.truncated,
      stopped: result.stopped,
      durationMs: result.durationMs,
    },
    notable: result.deleted > 0 || result.truncated,
  };
}
