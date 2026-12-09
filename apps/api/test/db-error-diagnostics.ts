/**
 * Test diagnostics only: describes the error behind a request that failed with a 500, from
 * the error line the server logged for it (`errorCode`, plus the serialized `err`).
 *
 * A raw query the database aborts (`$queryRaw` row locks) is logged as Prisma `P2010` whatever
 * the cause; the PostgreSQL error is kept in `err.meta.driverAdapterError.cause` (shape checked
 * against the real client in packages/db/src/errors.test.ts). This reads only its SQLSTATE
 * (`originalCode`), adapter `kind` and primary message (`originalMessage`), never the query,
 * its parameters or anything else on the line, and masks the values PostgreSQL quotes in a
 * message (`invalid input syntax for type uuid: "…"`, `value "…" is out of range`), keeping
 * the identifiers it quotes (`relation "Ticket"`, `constraint "…"`).
 */

const MAX_MESSAGE_LENGTH = 300;

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** A PostgreSQL message with input values masked, on one line, bounded in length. */
export function maskDatabaseMessage(message: string): string {
  const masked = message
    .replace(/\s+/g, ' ')
    .trim()
    // A value follows a colon (`…for type uuid: "x"`) or the word "value" (`value "x" is …`).
    .replace(/(:\s*|\bvalue\s+)"(?:[^"]|"")*"/gi, '$1"[value]"');
  return masked.length > MAX_MESSAGE_LENGTH ? `${masked.slice(0, MAX_MESSAGE_LENGTH)}…` : masked;
}

/**
 * `errorCode="P2010" sqlState="55P03" kind="postgres" dbError="canceling statement due to lock
 * timeout"`; the database fields are left out when the error has none (a model-query or
 * non-database error), and `errorCode="none"` when no error line was logged for the request.
 */
export function describeLoggedError(line: Record<string, unknown> | undefined): string {
  const errorCode = text(line?.errorCode) ?? 'none';
  const cause = field(field(field(line?.err, 'meta'), 'driverAdapterError'), 'cause');
  const parts = [`errorCode=${JSON.stringify(errorCode)}`];
  const sqlState = text(field(cause, 'originalCode'));
  if (sqlState) parts.push(`sqlState=${JSON.stringify(sqlState)}`);
  const kind = text(field(cause, 'kind'));
  if (kind) parts.push(`kind=${JSON.stringify(kind)}`);
  const message = text(field(cause, 'originalMessage'));
  if (message) parts.push(`dbError=${JSON.stringify(maskDatabaseMessage(message))}`);
  return parts.join(' ');
}
