import { postgresErrorCode, prismaErrorCode } from '@pulsedesk/db';

/**
 * Errors a whole transaction may safely be re-run for:
 * - P2034: PostgreSQL aborted it on a serialization failure or deadlock (40001 / 40P01);
 * - P2003: a foreign key was violated because a concurrent transaction deleted the row it
 *   referenced after this one checked it. Re-running re-validates against the new state,
 *   so the caller gets the normal answer (e.g. "no team with this ID") instead of a 500.
 * Lock ordering (docs/architecture/data-model.md, "Concurrency") makes both rare; this is
 * the safety net, not the mechanism.
 */
const RETRYABLE: ReadonlySet<string> = new Set(['P2034', 'P2003']);

/**
 * The same deadlock and serialization failure, when the statement PostgreSQL aborted was a raw
 * query (the `SELECT … FOR UPDATE` / `FOR KEY SHARE` row locks): Prisma then reports P2010
 * ("Raw query failed") for every database error, so only these two SQLSTATEs inside it are
 * retried. Any other P2010 (a syntax error, a constraint violation…) is a bug, not a race, and
 * is rethrown at once.
 */
const RETRYABLE_RAW_SQLSTATES: ReadonlySet<string> = new Set(['40P01', '40001']);

const MAX_ATTEMPTS = 3;

/** Whether `error` is a conflict that re-running the whole transaction can resolve. */
export function isRetryableTransactionError(error: unknown): boolean {
  const code = prismaErrorCode(error);
  if (code === undefined) return false;
  if (RETRYABLE.has(code)) return true;
  if (code !== 'P2010') return false;
  const sqlState = postgresErrorCode(error);
  return sqlState !== undefined && RETRYABLE_RAW_SQLSTATES.has(sqlState);
}

/** Runs `transaction`, re-running it from scratch up to twice on a retryable conflict. */
export async function withTransactionRetry<T>(transaction: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await transaction();
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !isRetryableTransactionError(error)) throw error;
    }
  }
}
