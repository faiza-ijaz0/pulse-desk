import { describe, expect, it } from 'vitest';
import { createPrismaClient, runTransaction, type Database } from './client.ts';

// Never connected: every assertion here is decided before a query is sent.
const UNREACHABLE = 'postgresql://nobody:unused@localhost:1/pulsedesk_test';

describe('createPrismaClient (no database)', () => {
  const inert = createPrismaClient({ connectionString: UNREACHABLE, tenantGuard: false });
  const active = createPrismaClient({
    connectionString: UNREACHABLE,
    tenantGuard: false,
    dbContext: { apply: 'on', violations: 'enforce' },
  });

  it('refuses $extends, which would yield an unrouted copy', () => {
    for (const db of [inert, active]) {
      // eslint-disable-next-line no-restricted-syntax -- proving the client refuses it
      expect(() => db.$extends({})).toThrow(/cannot be extended/);
    }
  });

  it('routes $transaction through one stable function', () => {
    expect(active.$transaction).toBe(active.$transaction);
  });

  it('rejects a $transaction argument that is neither a function nor an array', async () => {
    await expect(active.$transaction('BEGIN' as never)).rejects.toThrow(TypeError);
  });

  it('runTransaction refuses invalid characteristics before connecting, inert or not', async () => {
    for (const db of [inert, active]) {
      await expect(
        runTransaction(db, () => Promise.resolve(1), { statementTimeoutMs: 0 }),
      ).rejects.toThrow(RangeError);
    }
  });

  it('a batch $transaction refuses characteristics (they need an interactive transaction)', async () => {
    for (const db of [inert, active]) {
      await expect(db.$transaction([], { readOnly: true } as never)).rejects.toThrow(
        /interactive transaction/,
      );
    }
  });

  it('runTransaction goes through the client`s own $transaction, options unchanged', async () => {
    // So a test double that wraps $transaction (to inject a failure, or record options) sees
    // every transaction a repository opens.
    const seen: unknown[] = [];
    const double = {
      $transaction: (fn: (tx: never) => Promise<unknown>, options: unknown) => {
        seen.push(options);
        return fn({} as never);
      },
    } as unknown as Database;
    const options = { readOnly: true, statementTimeoutMs: 100 };
    await expect(runTransaction(double, () => Promise.resolve('done'), options)).resolves.toBe(
      'done',
    );
    expect(seen).toEqual([options]);
  });

  it('enforce mode refuses a tenant query without context, before connecting', async () => {
    await expect(active.ticket.findMany()).rejects.toThrow(/needs a tenant context/);
    await expect(active.$queryRaw`SELECT 1`).rejects.toThrow(/raw SQL without a database context/);
  });
});

describe('enforce and log modes (no database: queries fail to connect after the checks)', () => {
  const SECRET = 'tok_live_do-not-log-this-value';
  const notAContextError = (error: unknown) =>
    !(error instanceof Error && /violation/i.test(error.message));

  it('enforce: all four raw methods are refused without a context, before connecting', async () => {
    const db = createPrismaClient({
      connectionString: UNREACHABLE,
      tenantGuard: false,
      dbContext: { apply: 'off', violations: 'enforce' },
    });
    const raw = [
      db.$queryRaw`SELECT ${SECRET}`,
      db.$executeRaw`SELECT ${SECRET}`,
      db.$queryRawUnsafe('SELECT $1', SECRET),
      db.$executeRawUnsafe('SELECT $1', SECRET),
    ];
    for (const query of raw) {
      await expect(query).rejects.toThrow(/raw SQL without a database context/);
    }
  });

  it('log: reports names only (never argument values), then runs the query unchanged', async () => {
    const violations: unknown[] = [];
    const db = createPrismaClient({
      connectionString: UNREACHABLE,
      tenantGuard: false,
      dbContext: { apply: 'off', violations: 'log', onViolation: (v) => violations.push(v) },
    });
    const attempts = [
      db.$queryRawUnsafe('SELECT $1', SECRET),
      db.$executeRaw`SELECT ${SECRET}`,
      db.ticket.findMany({ where: { subject: SECRET } }),
      db.user.findFirst({ where: { email: SECRET, memberships: { some: {} } } }),
    ];
    for (const attempt of attempts) {
      // The query went on to the (unreachable) database: log mode never refuses it.
      await expect(attempt.catch((error: unknown) => notAContextError(error))).resolves.toBe(true);
    }
    expect(violations).toEqual([
      {
        model: undefined,
        operation: '$queryRawUnsafe',
        contextKind: 'none',
        reason: 'is raw SQL without a database context',
      },
      {
        model: undefined,
        operation: '$executeRaw',
        contextKind: 'none',
        reason: 'is raw SQL without a database context',
      },
      {
        model: 'Ticket',
        operation: 'findMany',
        contextKind: 'none',
        reason: 'needs a tenant context',
      },
      {
        model: 'User',
        operation: 'findFirst',
        contextKind: 'none',
        reason: 'reaches User.memberships (row-level secured) without a database context',
      },
    ]);
    expect(JSON.stringify(violations)).not.toContain(SECRET);
  });

  it('refuses a mistyped mode instead of treating it as "neither enforce nor log"', () => {
    for (const dbContext of [
      { apply: 'on', violations: 'enforced' },
      { apply: 'yes', violations: 'log' },
    ]) {
      expect(() =>
        createPrismaClient({ connectionString: UNREACHABLE, dbContext: dbContext as never }),
      ).toThrow(TypeError);
    }
    expect(() =>
      createPrismaClient({ connectionString: UNREACHABLE, tenantGuard: 'warn' as never }),
    ).toThrow(TypeError);
  });
});

describe('tenant guard modes', () => {
  const SECRET = 'customer-secret@example.invalid';

  it('enforce (and true) throws before connecting', async () => {
    for (const tenantGuard of ['enforce', true] as const) {
      const db = createPrismaClient({ connectionString: UNREACHABLE, tenantGuard });
      await expect(db.ticket.findMany({ where: { subject: SECRET } })).rejects.toThrow(
        'Tenant scope violation: Ticket.findMany is missing organizationId in `where`',
      );
    }
  });

  it('log detects the same violations, reports names only, and runs the query', async () => {
    const seen: unknown[] = [];
    const db = createPrismaClient({
      connectionString: UNREACHABLE,
      tenantGuard: 'log',
      onTenantScopeViolation: (v) => seen.push(v),
    });
    const attempts = [
      db.ticket.findMany({ where: { subject: SECRET } }),
      db.customer.create({ data: { email: SECRET } as never }),
      db.tag.upsert({ where: { id: SECRET }, create: { name: SECRET } as never, update: {} }),
      db.ticket.findMany({ where: { organizationId: '0b6f4f7e-1d2a-4c3b-9e8f-000000000001' } }),
    ];
    for (const attempt of attempts) {
      await expect(attempt).rejects.not.toThrow(/Tenant scope violation/); // connection error
    }
    expect(seen).toEqual([
      { model: 'Ticket', operation: 'findMany', reason: 'is missing organizationId in `where`' },
      { model: 'Customer', operation: 'create', reason: 'is missing organizationId in `data`' },
      { model: 'Tag', operation: 'upsert', reason: 'is missing organizationId in `where`' },
    ]);
    expect(JSON.stringify(seen)).not.toContain(SECRET);
  });

  it('off (and false) checks nothing', async () => {
    const seen: unknown[] = [];
    for (const tenantGuard of ['off', false] as const) {
      const db = createPrismaClient({
        connectionString: UNREACHABLE,
        tenantGuard,
        onTenantScopeViolation: (v) => seen.push(v),
      });
      await expect(db.ticket.findMany()).rejects.not.toThrow(/Tenant scope violation/);
    }
    expect(seen).toEqual([]);
  });
});
