import { describe, expect, it } from 'vitest';
import { captureLogs } from '../../test/helpers.ts';
import { VIOLATION_LOG_INTERVAL_MS, databaseIsolationOptions } from './database-isolation.ts';
import { createLogger } from './logger.ts';

function setup(env: Parameters<typeof databaseIsolationOptions>[0]) {
  const logs = captureLogs();
  const logger = createLogger({ level: 'info', version: 'test', destination: logs.stream });
  let clock = 0;
  const options = databaseIsolationOptions(env, logger, () => clock);
  return { logs, options, advance: (ms: number) => (clock += ms) };
}

const unset = {
  NODE_ENV: 'production',
  DB_TENANT_CONTEXT: undefined,
  DB_CONTEXT_VIOLATIONS: undefined,
  DB_TENANT_GUARD: undefined,
} as const;

describe('databaseIsolationOptions', () => {
  it('all unset (production today): no dbContext, the guard keeps its default', () => {
    const { options } = setup(unset);
    expect(options.dbContext).toBeUndefined();
    expect(options.tenantGuard).toBeUndefined();
  });

  it('either context setting turns the checks on, defaulting to apply off + log', () => {
    expect(setup({ ...unset, DB_CONTEXT_VIOLATIONS: 'log' }).options.dbContext).toMatchObject({
      apply: 'off',
      violations: 'log',
    });
    expect(setup({ ...unset, DB_TENANT_CONTEXT: 'off' }).options.dbContext).toMatchObject({
      apply: 'off',
      violations: 'log',
    });
    expect(
      setup({
        ...unset,
        NODE_ENV: 'test',
        DB_TENANT_CONTEXT: 'on',
        DB_CONTEXT_VIOLATIONS: 'enforce',
      }).options.dbContext,
    ).toMatchObject({ apply: 'on', violations: 'enforce' });
  });

  it('passes the tenant guard mode through', () => {
    expect(setup({ ...unset, DB_TENANT_GUARD: 'log' }).options.tenantGuard).toBe('log');
  });

  it('logs context violations by name, once per interval per kind, with a suppressed count', () => {
    const { logs, options, advance } = setup({ ...unset, DB_CONTEXT_VIOLATIONS: 'log' });
    const report = options.dbContext!.onViolation!;
    const ticket = {
      model: 'Ticket',
      operation: 'findMany',
      contextKind: 'none',
      reason: 'needs a tenant context',
    } as const;
    report(ticket);
    report(ticket);
    report(ticket);
    report({ ...ticket, model: undefined, operation: '$queryRaw', reason: 'is raw SQL' });
    advance(VIOLATION_LOG_INTERVAL_MS);
    report(ticket);
    expect(
      logs.lines.map(({ event, model, operation, contextKind, reason, suppressed, msg }) => ({
        event,
        model,
        operation,
        contextKind,
        reason,
        suppressed,
        msg,
      })),
    ).toEqual([
      {
        ...ticket,
        event: 'db_context_violation',
        suppressed: 0,
        msg: 'Database context violation',
      },
      {
        event: 'db_context_violation',
        model: null,
        operation: '$queryRaw',
        contextKind: 'none',
        reason: 'is raw SQL',
        suppressed: 0,
        msg: 'Database context violation',
      },
      {
        ...ticket,
        event: 'db_context_violation',
        suppressed: 2,
        msg: 'Database context violation',
      },
    ]);
  });

  it('logs tenant guard violations the same way, names only', () => {
    const { logs, options } = setup({ ...unset, DB_TENANT_GUARD: 'log' });
    options.onTenantScopeViolation!({
      model: 'Ticket',
      operation: 'findMany',
      reason: 'is missing organizationId in `where`',
    });
    expect(logs.lines).toEqual([
      expect.objectContaining({
        level: 'warn',
        event: 'tenant_scope_violation',
        model: 'Ticket',
        operation: 'findMany',
        reason: 'is missing organizationId in `where`',
        suppressed: 0,
        msg: 'Tenant scope violation',
      }),
    ]);
    expect(Object.keys(logs.lines[0]!)).not.toEqual(
      expect.arrayContaining(['args', 'sql', 'params', 'query', 'where']),
    );
  });
});
