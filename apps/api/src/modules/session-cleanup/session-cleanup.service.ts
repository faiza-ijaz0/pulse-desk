import { dbContext, runWithDbContext } from '@pulsedesk/db';
import type { Clock } from '../../lib/clock.ts';
import type { PeriodicRunOptions } from '../../lib/periodic-job.ts';
import type {
  SessionCleanupCutoffs,
  SessionCleanupRepository,
} from './session-cleanup.repository.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Batches per run: with the batch size, the most one run deletes. */
export const DEFAULT_MAX_BATCHES = 10;

export type SessionCleanupResult = {
  deleted: number;
  batches: number;
  /** The run hit its batch limit with more to delete; the next run continues. */
  truncated: boolean;
  /** A shutdown ended the run early. */
  stopped: boolean;
  durationMs: number;
};

/**
 * The cutoffs for a run at `now`. Pure. Every cutoff lies at least `retentionDays` (≥ 1) in
 * the past, and the idle cutoff another full idle timeout before that, so the cleanup can
 * only remove sessions that authentication already refuses.
 */
export function sessionCleanupCutoffs(
  now: Date,
  { retentionDays, idleTimeoutMinutes }: { retentionDays: number; idleTimeoutMinutes: number },
): SessionCleanupCutoffs {
  if (!Number.isInteger(retentionDays) || retentionDays < 1) {
    throw new Error('retentionDays must be a positive integer');
  }
  const retentionCutoff = new Date(now.getTime() - retentionDays * DAY);
  return {
    revokedBefore: retentionCutoff,
    expiredBefore: retentionCutoff,
    lastSeenBefore: new Date(retentionCutoff.getTime() - idleTimeoutMinutes * MINUTE),
  };
}

/**
 * Deletes ended sessions (docs/architecture/auth-and-sessions.md, "Session cleanup") in
 * bounded batches. It records only counts: no session IDs, users or addresses are logged.
 */
export function createSessionCleanupService({
  repository,
  clock,
  retentionDays,
  idleTimeoutMinutes,
  batchSize,
  maxBatches = DEFAULT_MAX_BATCHES,
}: {
  repository: SessionCleanupRepository;
  clock: Clock;
  retentionDays: number;
  idleTimeoutMinutes: number;
  batchSize: number;
  maxBatches?: number;
}) {
  return {
    /** Runs as the system operation `session-cleanup`: sessions are not tenant data. */
    cleanup(options: PeriodicRunOptions): Promise<SessionCleanupResult> {
      return runWithDbContext(dbContext.system('session-cleanup'), () => cleanupAll(options));
    },
  };

  async function cleanupAll(options: PeriodicRunOptions): Promise<SessionCleanupResult> {
    const started = clock.now();
    // One set of cutoffs per run, so batches agree on what "ended long enough" means.
    const cutoffs = sessionCleanupCutoffs(started, { retentionDays, idleTimeoutMinutes });
    let deleted = 0;
    let batches = 0;
    let truncated = false;
    let stopped = false;
    for (;;) {
      if (options.shouldStop()) {
        stopped = true;
        break;
      }
      if (batches === maxBatches) {
        truncated = true;
        break;
      }
      const count = await repository.deleteEndedBatch(cutoffs, batchSize);
      batches++;
      deleted += count;
      if (count < batchSize) break;
    }
    return {
      deleted,
      batches,
      truncated,
      stopped,
      durationMs: clock.now().getTime() - started.getTime(),
    };
  }
}

export type SessionCleanupService = ReturnType<typeof createSessionCleanupService>;
