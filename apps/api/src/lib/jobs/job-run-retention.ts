import type { PeriodicRunOptions } from '../periodic-job.ts';
import type { JobRunReport } from './job-runner.ts';
import type { JobStore } from './job.repository.ts';

/** Retention runs once a day (durable mode only; never under NODE_ENV=test). */
export const JOB_RUN_RETENTION_INTERVAL_SECONDS = 86_400;
export const JOB_RUN_RETENTION_BATCH_SIZE = 1_000;
export const JOB_RUN_RETENTION_MAX_BATCHES = 10;

/**
 * The durable scheduler's own history retention (daily, durable mode only): deletes finished
 * JobRun rows older than `retentionDays`, in bounded batches, each its own short transaction.
 * A running run, or a schedule's current run, is never deleted (job.repository.ts prune()).
 * It touches nothing but JobRun: no ticket, audit or session history.
 */
export function createJobRunRetention({
  store,
  retentionDays,
  batchSize = JOB_RUN_RETENTION_BATCH_SIZE,
  maxBatches = JOB_RUN_RETENTION_MAX_BATCHES,
}: {
  store: Pick<JobStore, 'prune'>;
  retentionDays: number;
  batchSize?: number;
  maxBatches?: number;
}) {
  return {
    async run({ shouldStop }: PeriodicRunOptions): Promise<JobRunReport> {
      let deleted = 0;
      let batches = 0;
      let truncated = false;
      let stopped = false;
      for (;;) {
        if (shouldStop()) {
          stopped = true;
          break;
        }
        if (batches === maxBatches) {
          truncated = true;
          break;
        }
        const count = await store.prune({ retentionDays, batchSize });
        batches++;
        deleted += count;
        if (count < batchSize) break;
      }
      return {
        fields: { deleted, batches, truncated, stopped },
        notable: deleted > 0 || truncated,
      };
    },
  };
}
