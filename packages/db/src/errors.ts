import { Prisma } from './generated/prisma/client.ts';

/**
 * Prisma error codes that mean "the database can't be used right now" rather than "this
 * query is wrong": bad credentials (P1000), unreachable server (P1001), timeouts (P1002,
 * P1008), missing database (P1003), dropped connection (P1017), pool exhausted (P2024).
 * https://www.prisma.io/docs/orm/reference/error-reference
 *
 * The socket codes are the same outages when the pg adapter can't recognize the error and
 * Prisma passes the raw code through, e.g. the AggregateError Node throws when `localhost`
 * refuses on both ::1 and 127.0.0.1 surfaces as `ECONNREFUSED` instead of P1001. They count
 * only on Prisma errors (see prismaErrorCode), so other services' socket errors don't.
 */
const UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'P1000',
  'P1001',
  'P1002',
  'P1003',
  'P1008',
  'P1017',
  'P2024',
  'ECONNREFUSED',
  'ENOTFOUND',
  'ECONNRESET',
  'ETIMEDOUT',
]);

/** The Prisma error code (e.g. `P2002`, `P1000`) of a Prisma error, if it has one. */
export function prismaErrorCode(error: unknown): string | undefined {
  if (error instanceof Prisma.PrismaClientKnownRequestError) return error.code;
  if (error instanceof Prisma.PrismaClientInitializationError) return error.errorCode;
  return undefined;
}

/**
 * The PostgreSQL SQLSTATE (e.g. `40P01`) behind a Prisma error that came through the driver
 * adapter, if there is one. A raw query (`$queryRaw`, `$executeRaw`) that the database aborts
 * always surfaces as `P2010` ("Raw query failed"), whatever the cause, with the adapter's error
 * kept in `meta.driverAdapterError`; its `cause.originalCode` is the SQLSTATE (set by
 * @prisma/adapter-pg). Model queries map some of these to their own codes instead (a deadlock
 * becomes P2034), so this matters for raw queries such as `SELECT … FOR UPDATE` row locks.
 */
export function postgresErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return undefined;
  const adapterError: unknown = error.meta?.driverAdapterError;
  if (typeof adapterError !== 'object' || adapterError === null) return undefined;
  const cause: unknown = (adapterError as { cause?: unknown }).cause;
  if (typeof cause !== 'object' || cause === null) return undefined;
  const code: unknown = (cause as { originalCode?: unknown }).originalCode;
  return typeof code === 'string' ? code : undefined;
}

/**
 * The error code when `error` means the database is unreachable or refused the connection,
 * otherwise undefined. Callers answer 503 and log the code; the message is never shown to users.
 */
export function databaseUnavailableCode(error: unknown): string | undefined {
  const code = prismaErrorCode(error);
  return code !== undefined && UNAVAILABLE_CODES.has(code) ? code : undefined;
}
