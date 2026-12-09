import { databaseUnavailableCode, postgresErrorCode, prismaErrorCode } from '@pulsedesk/db';

/** Why durable scheduling isn't active: fixed codes, safe to log and to show operators. */
export type SchedulerReason =
  | 'TABLES_MISSING'
  | 'SCHEMA_MISMATCH'
  | 'PERMISSION_DENIED'
  | 'INIT_FAILED'
  | 'DATABASE_UNAVAILABLE';

/** The durable tables exist but are not what this code needs (raised by the startup probe). */
export class JobSchemaError extends Error {
  constructor(readonly reason: 'TABLES_MISSING' | 'SCHEMA_MISMATCH') {
    super(`Durable job tables unusable: ${reason}`);
    this.name = 'JobSchemaError';
  }
}

const ERROR_CODE = /^[A-Z0-9_]{1,64}$/;

/**
 * A code for logs and the JobRun / JobSchedule error columns: the PostgreSQL SQLSTATE behind
 * a raw query, else the Prisma code, else UNHANDLED. Never the message: database messages can
 * quote values (a key that already exists, say).
 */
export function errorCodeOf(error: unknown): string {
  const code = postgresErrorCode(error) ?? prismaErrorCode(error);
  return code !== undefined && ERROR_CODE.test(code) ? code : 'UNHANDLED';
}

/** Keeps a code only if it has the stored format (the CHECK constraint's), else UNHANDLED. */
export function sanitizeErrorCode(code: string): string {
  return ERROR_CODE.test(code) ? code : 'UNHANDLED';
}

/**
 * Classifies a durable-scheduler startup failure (docs/architecture/background-jobs.md,
 * "Modes"). DATABASE_UNAVAILABLE is transient: startup retries it and never falls back to
 * timers for it. Everything else is a fallback reason.
 */
export function classifyInitError(error: unknown): SchedulerReason {
  if (error instanceof JobSchemaError) return error.reason;
  if (databaseUnavailableCode(error) !== undefined) return 'DATABASE_UNAVAILABLE';
  const sqlState = postgresErrorCode(error);
  const prisma = prismaErrorCode(error);
  // 42P01 undefined_table (P2021 when a model query hits it).
  if (sqlState === '42P01' || prisma === 'P2021') return 'TABLES_MISSING';
  // 42703 undefined_column, 42804 datatype_mismatch (P2022: a column the client expects).
  if (sqlState === '42703' || sqlState === '42804' || prisma === 'P2022') {
    return 'SCHEMA_MISMATCH';
  }
  if (sqlState === '42501') return 'PERMISSION_DENIED';
  return 'INIT_FAILED';
}
