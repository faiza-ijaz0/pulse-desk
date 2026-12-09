import type { Database } from '@pulsedesk/db';
import type { Clock } from './clock.ts';

/**
 * Where a background run reads "now". The SLA and auto-close sweeps judge every ticket in a
 * run against one instant from here, so in production that instant comes from PostgreSQL:
 * every API instance then agrees on it, whatever its own clock says.
 */
export type TimeSource = { now(): Promise<Date> };

/** A TimeSource backed by an injected Clock (tests, and anything that needs no database). */
export function clockTimeSource(clock: Clock): TimeSource {
  return { now: () => Promise.resolve(clock.now()) };
}

/**
 * Instants cross from PostgreSQL to JavaScript as **epoch milliseconds**, never as timestamptz
 * values. `@prisma/adapter-pg` (7.10.1, `normalize_timestamptz`) drops the offset PostgreSQL
 * sends with a timestamptz and labels the session-local wall time as UTC, so a timestamptz read
 * through `$queryRaw` is off by the session's TimeZone offset unless that zone is UTC (found by
 * test/integration/db-time.int.test.ts on a server running Asia/Shanghai). `extract(epoch …)`
 * of a timestamptz is an absolute number whatever the TimeZone, and float8 holds these values
 * exactly. Use `epochMs(Prisma.sql…)` in SELECT lists and `fromEpochMs` on the result.
 */
export function fromEpochMs(value: unknown): Date {
  const millis = typeof value === 'bigint' ? Number(value) : value;
  if (typeof millis !== 'number' || !Number.isFinite(millis)) {
    throw new Error('Database returned an invalid timestamp');
  }
  return new Date(millis);
}

/**
 * PostgreSQL's statement time. `statement_timestamp()` is a timestamptz, an absolute instant;
 * read as epoch milliseconds (above), the result doesn't depend on the session's TimeZone.
 * Callers keep comparing it with the `timestamp(3)` UTC columns through utcTimestamp()
 * (sql-time.ts), as before. A failure is a database failure: the run fails exactly as when its
 * first query fails.
 */
export function createDatabaseTimeSource(db: Pick<Database, '$queryRaw'>): TimeSource {
  return {
    async now() {
      const rows = await db.$queryRaw<{ epochMs: unknown }[]>`
        SELECT floor(extract(epoch FROM statement_timestamp()) * 1000)::float8 AS "epochMs"`;
      const row = rows[0];
      if (!row) throw new Error('Database returned no time');
      return fromEpochMs(row.epochMs);
    },
  };
}
