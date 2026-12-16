import type {
  CreatePrismaClientOptions,
  DbContextViolation,
  TenantScopeViolation,
} from '@pulsedesk/db';
import type { Env } from '../config/env.ts';
import type { Logger } from './logger.ts';

/** After its first report, one kind of violation is logged at most once per this interval. */
export const VIOLATION_LOG_INTERVAL_MS = 60_000;

type IsolationEnv = Pick<
  Env,
  'NODE_ENV' | 'DB_TENANT_CONTEXT' | 'DB_CONTEXT_VIOLATIONS' | 'DB_TENANT_GUARD'
>;

/**
 * Logs each kind of violation (the same names and reason) the first time, then at most once
 * per interval with the number suppressed since, so a log-only rollout can't flood the logs.
 * Only names are logged (model, operation, context kind, reason): violations never carry
 * argument values, SQL text or parameters.
 */
function throttled<V>(
  key: (violation: V) => string,
  log: (violation: V, suppressed: number) => void,
  now: () => number,
) {
  const seen = new Map<string, { loggedAt: number; suppressed: number }>();
  return (violation: V) => {
    const k = key(violation);
    const entry = seen.get(k);
    const at = now();
    if (entry && at - entry.loggedAt < VIOLATION_LOG_INTERVAL_MS) {
      entry.suppressed += 1;
      return;
    }
    log(violation, entry?.suppressed ?? 0);
    seen.set(k, { loggedAt: at, suppressed: 0 });
  };
}

/**
 * The database client's isolation options from configuration (Phase 3, M2).
 *
 * - DB_TENANT_CONTEXT and DB_CONTEXT_VIOLATIONS both unset: no `dbContext`, so the client is
 *   inert (no checks, no settings), exactly as before M2. Either set: checks run, with
 *   `apply` defaulting to off and `violations` to log.
 * - DB_TENANT_GUARD unset: the guard keeps its default (enforce outside production, off in
 *   production).
 */
export function databaseIsolationOptions(
  env: IsolationEnv,
  logger: Logger,
  now: () => number = Date.now,
): Pick<CreatePrismaClientOptions, 'dbContext' | 'tenantGuard' | 'onTenantScopeViolation'> {
  const onViolation = throttled<DbContextViolation>(
    (v) => `${v.model ?? 'raw'}|${v.operation}|${v.contextKind}|${v.reason}`,
    (v, suppressed) =>
      logger.warn(
        {
          event: 'db_context_violation',
          model: v.model ?? null,
          operation: v.operation,
          contextKind: v.contextKind,
          reason: v.reason,
          suppressed,
        },
        'Database context violation',
      ),
    now,
  );
  const onTenantScopeViolation = throttled<TenantScopeViolation>(
    (v) => `${v.model}|${v.operation}|${v.reason}`,
    (v, suppressed) =>
      logger.warn(
        {
          event: 'tenant_scope_violation',
          model: v.model,
          operation: v.operation,
          reason: v.reason,
          suppressed,
        },
        'Tenant scope violation',
      ),
    now,
  );

  const contextConfigured =
    env.DB_TENANT_CONTEXT !== undefined || env.DB_CONTEXT_VIOLATIONS !== undefined;
  return {
    ...(contextConfigured && {
      dbContext: {
        apply: env.DB_TENANT_CONTEXT ?? 'off',
        violations: env.DB_CONTEXT_VIOLATIONS ?? 'log',
        onViolation,
      },
    }),
    ...(env.DB_TENANT_GUARD !== undefined && { tenantGuard: env.DB_TENANT_GUARD }),
    onTenantScopeViolation,
  };
}
