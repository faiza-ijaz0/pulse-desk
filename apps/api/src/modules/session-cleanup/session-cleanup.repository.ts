import type { Database } from '@pulsedesk/db';
import { utcTimestamp } from '../../lib/sql-time.ts';

/**
 * A session is deleted only once it has been over for longer than the retention period, by
 * whichever ended it first. Each cutoff is strictly in the past, so an active session (not
 * revoked, before its absolute expiry and used within the idle timeout) never matches.
 */
export type SessionCleanupCutoffs = {
  /** Revoked (sign-out, revocation, rotation) before this time. */
  revokedBefore: Date;
  /** Past its absolute expiry before this time. */
  expiredBefore: Date;
  /** Last used before this time: idle-expired for longer than the retention period. */
  lastSeenBefore: Date;
};

/**
 * Data access for the session cleanup job. `Session` is global (not tenant-owned), so the
 * cross-organization delete is by design.
 */
export function createSessionCleanupRepository(db: Database) {
  return {
    /**
     * Deletes at most `limit` ended sessions and returns how many it deleted. Rows locked by
     * a concurrent request (e.g. a sign-out of that session) are skipped, so the job never
     * waits on user traffic; the next batch or run picks them up.
     *
     * The batch is chosen once, in a MATERIALIZED CTE, and the delete joins to it. Written as
     * `WHERE "id" IN (SELECT … LIMIT n FOR UPDATE SKIP LOCKED)`, a nested-loop semi-join could
     * re-run the subquery for every outer row, each run picking (and locking) fresh rows, so
     * one statement deleted far more than `limit` (seen: LIMIT 2 deleted 7).
     */
    deleteEndedBatch(cutoffs: SessionCleanupCutoffs, limit: number): Promise<number> {
      return db.$executeRaw`
        WITH "batch" AS MATERIALIZED (
          SELECT "id" FROM "Session"
          WHERE ("revokedAt" IS NOT NULL AND "revokedAt" < ${utcTimestamp(cutoffs.revokedBefore)})
             OR "expiresAt" < ${utcTimestamp(cutoffs.expiredBefore)}
             OR "lastSeenAt" < ${utcTimestamp(cutoffs.lastSeenBefore)}
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM "Session" USING "batch"
        WHERE "Session"."id" = "batch"."id"`;
    },
  };
}

export type SessionCleanupRepository = ReturnType<typeof createSessionCleanupRepository>;
