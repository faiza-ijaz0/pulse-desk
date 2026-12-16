import type { Prisma } from './generated/prisma/client.ts';

/**
 * Options for `runTransaction`. Prisma applies `isolationLevel` when it opens the transaction,
 * before anything else; the characteristics below run next, then the context settings, then
 * the callback (PostgreSQL requires the isolation level before any query; `READ ONLY` and
 * `SET LOCAL` may follow queries, but running them first keeps every order valid).
 */
export type TransactionOptions = {
  isolationLevel?: Prisma.TransactionIsolationLevel;
  /** Milliseconds Prisma waits for a connection. */
  maxWait?: number;
  /** Milliseconds the whole interactive transaction may take. */
  timeout?: number;
  /** `SET TRANSACTION READ ONLY`. */
  readOnly?: boolean;
  /** `SET LOCAL lock_timeout`, in milliseconds. */
  lockTimeoutMs?: number;
  /** `SET LOCAL statement_timeout`, in milliseconds. */
  statementTimeoutMs?: number;
  /** `SET LOCAL idle_in_transaction_session_timeout`, in milliseconds. */
  idleInTransactionSessionTimeoutMs?: number;
};

export type PrismaTransactionOptions = Pick<
  TransactionOptions,
  'isolationLevel' | 'maxWait' | 'timeout'
>;

const SET_LOCAL = [
  ['readOnly', null],
  ['lockTimeoutMs', 'lock_timeout'],
  ['statementTimeoutMs', 'statement_timeout'],
  ['idleInTransactionSessionTimeoutMs', 'idle_in_transaction_session_timeout'],
] as const;

/** Largest value PostgreSQL accepts for these settings (INT_MAX milliseconds). */
const MAX_MS = 2_147_483_647;

function milliseconds(name: string, value: number): string {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_MS) {
    throw new RangeError(`${name} must be a whole number of milliseconds from 1 to ${MAX_MS}.`);
  }
  return `${value}ms`;
}

/**
 * The statements that apply a transaction's characteristics, in order. Values are validated
 * integers, so the statements contain no caller text (they are sent with $executeRawUnsafe:
 * SET takes no bind parameters).
 */
export function characteristicStatements(options: TransactionOptions = {}): string[] {
  const statements: string[] = [];
  for (const [key, setting] of SET_LOCAL) {
    const value = options[key];
    if (value === undefined || value === false) continue;
    if (setting === null) {
      if (value !== true) throw new TypeError('readOnly must be a boolean.');
      statements.push('SET TRANSACTION READ ONLY');
    } else {
      statements.push(`SET LOCAL ${setting} = '${milliseconds(key, value as number)}'`);
    }
  }
  return statements;
}

/** The subset Prisma itself takes. */
export function prismaOptions(options: TransactionOptions = {}): PrismaTransactionOptions {
  const picked: PrismaTransactionOptions = {};
  if (options.isolationLevel !== undefined) picked.isolationLevel = options.isolationLevel;
  if (options.maxWait !== undefined) picked.maxWait = options.maxWait;
  if (options.timeout !== undefined) picked.timeout = options.timeout;
  return picked;
}
