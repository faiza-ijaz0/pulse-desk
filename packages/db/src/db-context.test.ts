import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CONTEXT_FREE_MODELS,
  DbContextError,
  MODEL_RELATIONS,
  NO_CONTEXT,
  SYSTEM_OPERATIONS,
  appliesSettings,
  continueInDbContext,
  contextViolation,
  currentDbContext,
  dbContext,
  inDbTransaction,
  isIssuedDbContext,
  isInternalDbStatement,
  runInDbTransactionScope,
  runInternalDbStatement,
  runWithDbContext,
  settingsFor,
  transitionError,
  type DbContext,
  type SystemOperation,
} from './db-context.ts';

const ORG_A = '0b6f4f7e-1d2a-4c3b-9e8f-000000000001';
const ORG_B = '0b6f4f7e-1d2a-4c3b-9e8f-000000000002';
const USER_1 = '6c1e7a90-5b4d-4e2f-8a7c-000000000001';
const USER_2 = '6c1e7a90-5b4d-4e2f-8a7c-000000000002';

const none = NO_CONTEXT;
const user1 = dbContext.user(USER_1);
const user2 = dbContext.user(USER_2);
const tenantA1 = dbContext.tenant(ORG_A, USER_1);
const tenantA2 = dbContext.tenant(ORG_A, USER_2);
const tenantANoUser = dbContext.tenant(ORG_A, null);
const tenantB1 = dbContext.tenant(ORG_B, USER_1);
const sweep = dbContext.system('sla-sweep-discovery');
const signup = dbContext.system('signup');

describe('context constructors', () => {
  it('build frozen, validated contexts', () => {
    expect(tenantA1).toEqual({ kind: 'tenant', organizationId: ORG_A, userId: USER_1 });
    expect(tenantANoUser).toEqual({ kind: 'tenant', organizationId: ORG_A, userId: null });
    expect(user1).toEqual({ kind: 'user', userId: USER_1 });
    expect(sweep).toEqual({ kind: 'system', operation: 'sla-sweep-discovery' });
    expect(Object.isFrozen(tenantA1)).toBe(true);
    expect(Object.isFrozen(NO_CONTEXT)).toBe(true);
  });

  it('normalise IDs to lower case, so equal IDs compare equal', () => {
    expect(dbContext.tenant(ORG_A.toUpperCase(), null)).toEqual(tenantANoUser);
  });

  it.each([
    ['empty organization', () => dbContext.tenant('', null)],
    ['malformed organization', () => dbContext.tenant('not-a-uuid', USER_1)],
    ['SQL in organization', () => dbContext.tenant(`${ORG_A}' OR '1'='1`, null)],
    ['empty user', () => dbContext.user('')],
    ['malformed tenant user', () => dbContext.tenant(ORG_A, 'x')],
    ['non-string user', () => dbContext.user(42 as unknown as string)],
  ])('refuse an invalid ID (%s)', (_label, build) => {
    expect(build).toThrow(DbContextError);
  });

  it('accept only allowlisted system operations', () => {
    for (const operation of SYSTEM_OPERATIONS) {
      expect(dbContext.system(operation).kind).toBe('system');
    }
    expect(() => dbContext.system('backfill-everything' as SystemOperation)).toThrow(
      /not an allowlisted system operation/,
    );
  });

  it('keep the approved closed list of system operations', () => {
    expect([...SYSTEM_OPERATIONS]).toEqual([
      'sla-sweep-discovery',
      'auto-close-discovery',
      'sla-pause-gate',
      'invitation-by-token',
      'signup',
      'session-cleanup',
      'jobs',
      'seed',
      'health',
    ]);
  });
});

describe('transitions', () => {
  const allowed: [string, DbContext, DbContext][] = [
    ['none → user', none, user1],
    ['none → tenant', none, tenantA1],
    ['none → system', none, sweep],
    ['none → none', none, none],
    ['user → same user', user1, user1],
    ['user → that user in an organization', user1, tenantA1],
    ['user → system step (invitation by token)', user1, dbContext.system('invitation-by-token')],
    ['tenant → same tenant', tenantA1, tenantA1],
    ['system → one organization (sweep candidate)', sweep, tenantANoUser],
    ['system → same operation', sweep, sweep],
  ];
  it.each(allowed)('allow %s', (_label, from, to) => {
    expect(transitionError(from, to, false)).toBeNull();
  });

  const refused: [string, DbContext, DbContext, RegExp][] = [
    ['tenant → other organization', tenantA1, tenantB1, /another organization/],
    ['tenant → same organization, other user', tenantA1, tenantA2, /tenant context/],
    ['tenant → same organization, no user', tenantA1, tenantANoUser, /tenant context/],
    ['tenant → user', tenantA1, user1, /user context/],
    ['tenant → system', tenantA1, sweep, /system context/],
    ['tenant → none', tenantA1, none, /none context/],
    ['user → other user', user1, user2, /another user/],
    ['user → other user in an organization', user1, tenantA2, /same user/],
    ['user → organization without the user', user1, tenantANoUser, /same user/],
    ['user → none', user1, none, /no context/],
    ['system → other operation', sweep, signup, /another system operation/],
    ['system → user', sweep, user1, /user context/],
    ['system → none', sweep, none, /none context/],
  ];
  it.each(refused)('refuse %s', (_label, from, to, message) => {
    expect(transitionError(from, to, false)).toMatch(message);
  });

  it('inside a transaction, refuse any change, even one allowed outside', () => {
    expect(transitionError(none, tenantA1, true)).toMatch(/inside a transaction/);
    expect(transitionError(user1, tenantA1, true)).toMatch(/inside a transaction/);
    expect(transitionError(tenantA1, tenantA1, true)).toBeNull();
  });
});

describe('scopes', () => {
  it('outside every scope, the context is none and no transaction is open', () => {
    expect(currentDbContext()).toBe(NO_CONTEXT);
    expect(inDbTransaction()).toBe(false);
  });

  it('nest, and restore the outer context when an inner scope ends', async () => {
    const seen: DbContext[] = [];
    await runWithDbContext(user1, async () => {
      seen.push(currentDbContext());
      await runWithDbContext(tenantA1, async () => {
        seen.push(currentDbContext());
        await Promise.resolve();
        seen.push(currentDbContext());
      });
      seen.push(currentDbContext());
    });
    seen.push(currentDbContext());
    expect(seen).toEqual([user1, tenantA1, tenantA1, user1, none]);
  });

  it('refuse an invalid transition, and run nothing', async () => {
    let ran = false;
    await expect(
      runWithDbContext(tenantA1, () =>
        runWithDbContext(tenantB1, () => {
          ran = true;
        }),
      ),
    ).rejects.toThrow(/another organization/);
    expect(ran).toBe(false);
  });

  it('follow awaits, Promise.all and timers, and keep concurrent scopes apart', async () => {
    const observe = (context: DbContext) =>
      runWithDbContext(context, async () => {
        const viaTimer = await new Promise<DbContext>((resolve) =>
          setTimeout(() => resolve(currentDbContext()), 2),
        );
        const [a, b] = await Promise.all([
          Promise.resolve().then(currentDbContext),
          new Promise<DbContext>((resolve) => queueMicrotask(() => resolve(currentDbContext()))),
        ]);
        return [viaTimer, a, b].every((seen) => seen === context);
      });
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => observe(i % 2 ? tenantA1 : tenantB1)),
    );
    expect(results.every(Boolean)).toBe(true);
  });

  it('await a lazy thenable inside the scope (so lazy Prisma queries run in it)', async () => {
    // A stand-in for a PrismaPromise: nothing happens until .then() is called.
    const lazy = () => ({
      then<R>(resolve: (value: DbContext) => R) {
        return Promise.resolve(resolve(currentDbContext()));
      },
    });
    expect(await runWithDbContext(tenantA1, lazy)).toBe(tenantA1);

    // The hazard the scope helper exists for: awaited outside, it sees no context.
    let escaped: ReturnType<typeof lazy> | undefined;
    await runWithDbContext(tenantA1, () => {
      escaped = lazy();
    });
    expect(await escaped!).toBe(NO_CONTEXT);
  });

  it('mark a transaction scope, in which the context may not change', async () => {
    await runWithDbContext(tenantA1, () =>
      runInDbTransactionScope(async () => {
        expect(inDbTransaction()).toBe(true);
        expect(currentDbContext()).toBe(tenantA1);
        await expect(runWithDbContext(tenantA1, () => 'same')).resolves.toBe('same');
        await expect(runWithDbContext(tenantB1, () => 'other')).rejects.toThrow(
          /inside a transaction/,
        );
      }),
    );
    expect(inDbTransaction()).toBe(false);
  });

  it('mark the client`s own statements, keeping the context', async () => {
    await runWithDbContext(tenantA1, async () => {
      expect(isInternalDbStatement()).toBe(false);
      await runInternalDbStatement(() => {
        expect(isInternalDbStatement()).toBe(true);
        expect(currentDbContext()).toBe(tenantA1);
        return Promise.resolve();
      });
      expect(isInternalDbStatement()).toBe(false);
    });
  });
});

describe('settings', () => {
  it('map each context to the transaction-local settings, empty meaning unset', () => {
    expect(settingsFor(tenantA1)).toEqual({ organizationId: ORG_A, userId: USER_1 });
    expect(settingsFor(tenantANoUser)).toEqual({ organizationId: ORG_A, userId: '' });
    expect(settingsFor(user1)).toEqual({ organizationId: '', userId: USER_1 });
    expect(settingsFor(sweep)).toEqual({ organizationId: '', userId: '' });
    expect(settingsFor(none)).toEqual({ organizationId: '', userId: '' });
    expect([tenantA1, user1, sweep, none].map(appliesSettings)).toEqual([true, true, false, false]);
  });
});

describe('which operations a context allows', () => {
  it('lists the models that will never have row-level security', () => {
    expect([...CONTEXT_FREE_MODELS].sort()).toEqual([
      'JobRun',
      'JobSchedule',
      'Session',
      'SlaPauseGate',
      'User',
    ]);
  });

  it('require a context for row-level-secured models, including ones added later', () => {
    for (const model of ['Ticket', 'Tag', 'Organization', 'OrganizationDeletion', 'NewModel']) {
      expect(contextViolation(model, {}, none)).toBe('needs a tenant context');
    }
  });

  it('let a user context read memberships and organizations, but not tenant data', () => {
    expect(contextViolation('Membership', {}, user1)).toBeNull();
    expect(contextViolation('Organization', {}, user1)).toBeNull();
    expect(contextViolation('Ticket', {}, user1)).toBe(
      'needs a tenant context, not a user context',
    );
  });

  it('let tenant and system contexts run anything (policies and functions decide)', () => {
    for (const context of [tenantA1, tenantANoUser, sweep]) {
      expect(contextViolation('Ticket', {}, context)).toBeNull();
      expect(contextViolation(undefined, {}, context)).toBeNull();
    }
  });

  it('require some context for raw SQL, which cannot be analysed', () => {
    expect(contextViolation(undefined, {}, none)).toBe('is raw SQL without a database context');
    expect(contextViolation(undefined, {}, user1)).toBeNull();
  });

  it('allow context-free models without context, unless they reach a secured relation', () => {
    expect(contextViolation('Session', { include: { user: true } }, none)).toBeNull();
    expect(contextViolation('User', { where: { email: 'x' } }, none)).toBeNull();
    const memberships = { select: { memberships: { select: { role: true } } } };
    expect(contextViolation('User', memberships, none)).toBe(
      'reaches User.memberships (row-level secured) without a database context',
    );
    expect(contextViolation('User', memberships, user1)).toBeNull();
    const nested = { include: { user: { select: { auditLogs: true } } } };
    expect(contextViolation('Session', nested, none)).toMatch(/User\.auditLogs/);
    expect(contextViolation('User', { select: { memberships: false } }, none)).toBeNull();
  });

  // Every place a Prisma argument can name a relation, on a context-free model.
  const reachesMemberships: [string, unknown][] = [
    ['include', { include: { memberships: true } }],
    ['_count', { select: { _count: { select: { memberships: true } } } }],
    ['where some', { where: { memberships: { some: { role: 'OWNER' } } } }],
    ['where none', { where: { memberships: { none: {} } } }],
    ['where in OR', { where: { OR: [{ email: 'x' }, { memberships: { every: {} } }] } }],
    ['where in NOT', { where: { NOT: { memberships: { some: {} } } } }],
    ['orderBy', { orderBy: [{ email: 'asc' }, { memberships: { _count: 'desc' } }] }],
    ['nested create', { data: { email: 'x', memberships: { create: { role: 'OWNER' } } } }],
    ['nested connect', { data: { memberships: { connect: [{ id: 'm' }] } } }],
    ['nested delete', { data: { memberships: { deleteMany: {} } } }],
    ['upsert update', { update: { memberships: { set: [] } }, create: {}, where: {} }],
  ];
  it.each(reachesMemberships)('see a secured relation reached through %s', (_, args) => {
    expect(contextViolation('User', args, none)).toMatch(/^reaches User\.memberships/);
    expect(contextViolation('User', args, user1)).toBeNull(); // Membership: user-reachable
  });

  it('follow relations through other models, and stop at the first unreachable one', () => {
    // Session → User → User.messages (tenant data), through a relation filter and an include.
    const viaUser = { where: { user: { is: { messages: { some: {} } } } } };
    expect(contextViolation('Session', viaUser, none)).toMatch(/^reaches User\.messages/);
    // In a user context: Organization → memberships is fine, Organization → tickets is not.
    expect(
      contextViolation(
        'Organization',
        { include: { memberships: { include: { user: true } } } },
        user1,
      ),
    ).toBeNull();
    expect(contextViolation('Organization', { include: { tickets: true } }, user1)).toBe(
      'reaches Organization.tickets, which needs a tenant context',
    );
    expect(
      contextViolation('Membership', { where: { assignedTickets: { some: {} } } }, user1),
    ).toMatch(/Membership\.assignedTickets/);
    expect(
      contextViolation('Organization', { select: { _count: { select: { tags: true } } } }, user1),
    ).toMatch(/Organization\.tags/);
    // A job row reaching its runs stays context-free.
    expect(contextViolation('JobSchedule', { include: { runs: true } }, none)).toBeNull();
  });

  it('do not mistake values for relations (a scalar filter or a string that names one)', () => {
    expect(contextViolation('User', { where: { name: 'memberships' } }, none)).toBeNull();
    expect(
      contextViolation('User', { where: { email: { in: ['memberships'] } } }, none),
    ).toBeNull();
    expect(contextViolation('User', { data: { emailVerifiedAt: new Date() } }, none)).toBeNull();
    expect(contextViolation('User', { select: { memberships: undefined } }, none)).toBeNull();
  });

  it('fail closed on models no list names (a new table needs a tenant context)', () => {
    expect(contextViolation('OrganizationDeletion', {}, none)).toBe('needs a tenant context');
    expect(contextViolation('SomeFutureModel', {}, user1)).toBe(
      'needs a tenant context, not a user context',
    );
    expect(contextViolation('SomeFutureModel', {}, tenantA1)).toBeNull();
  });

  it('treat an unknown context kind as a violation, never as allowed', () => {
    const forged = { kind: 'admin' } as unknown as DbContext;
    expect(contextViolation('Ticket', {}, forged)).toBe('has an invalid database context');
    expect(contextViolation(undefined, {}, forged)).toBe('has an invalid database context');
  });
});

describe('invalid contexts', () => {
  it('runWithDbContext accepts only contexts made by dbContext.*', async () => {
    const forged: unknown[] = [
      { kind: 'tenant', organizationId: ORG_A, userId: null }, // right shape, not issued
      { kind: 'system', operation: 'drop-everything' },
      { kind: 'admin' },
      { ...tenantA1 }, // a copy of an issued context
      null,
      undefined,
      'tenant',
    ];
    for (const context of forged) {
      expect(isIssuedDbContext(context)).toBe(false);
      await expect(runWithDbContext(context as DbContext, () => 'ran')).rejects.toThrow(
        DbContextError,
      );
    }
    for (const context of [none, user1, tenantA1, sweep]) {
      expect(isIssuedDbContext(context)).toBe(true);
    }
  });

  it('issued contexts are frozen, so they cannot be edited into another organization', () => {
    expect(Object.isFrozen(tenantA1)).toBe(true);
    expect(() => {
      (tenantA1 as { organizationId: string }).organizationId = ORG_B;
    }).toThrow(TypeError);
  });

  it('the constructors refuse malformed IDs and unlisted system operations', () => {
    expect(() => dbContext.tenant('not-a-uuid', null)).toThrow(DbContextError);
    expect(() => dbContext.tenant(ORG_A, '')).toThrow(DbContextError);
    expect(() => dbContext.user(`${USER_1} `)).toThrow(DbContextError);
    expect(() => dbContext.system('drop-everything' as SystemOperation)).toThrow(
      /not an allowlisted system operation/,
    );
  });
});

describe('MODEL_RELATIONS', () => {
  it('lists exactly the relation fields of prisma/schema.prisma', () => {
    const schema = readFileSync(new URL('../prisma/schema.prisma', import.meta.url), 'utf8');
    const models = new Map<string, string>();
    for (const match of schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
      models.set(match[1]!, match[2]!);
    }
    const fromSchema: Record<string, Record<string, string>> = {};
    for (const [model, body] of models) {
      fromSchema[model] = {};
      for (const line of body.split('\n')) {
        const [field, type] = line.trim().split(/\s+/);
        if (!field || !type || field.startsWith('@') || field.startsWith('//')) continue;
        const target = type.replace(/[?[\]]/g, '');
        if (models.has(target)) fromSchema[model][field] = target;
      }
    }
    expect(MODEL_RELATIONS).toEqual(fromSchema);
  });
});

describe('continueInDbContext (framework continuations such as Express next)', () => {
  it('returns synchronously, and work started inside keeps the context after it returns', async () => {
    const seen: string[] = [];
    let later: Promise<void> | undefined;
    const result = continueInDbContext(tenantA1, () => {
      seen.push(currentDbContext().kind);
      // Started here, finished long after continueInDbContext returned (as downstream
      // middleware is): it still runs in the context.
      later = new Promise<void>((resolve) => setTimeout(resolve, 5)).then(() => {
        seen.push(currentDbContext().kind);
      });
      return 'handed on';
    });
    expect(result).toBe('handed on');
    expect(currentDbContext()).toBe(none); // nothing outside fn sees it
    await later;
    expect(seen).toEqual(['tenant', 'tenant']);
    expect(currentDbContext()).toBe(none);
  });

  it('nests like runWithDbContext: user, then the same user in one organization', () => {
    const kinds = continueInDbContext(user1, () => [
      currentDbContext().kind,
      continueInDbContext(tenantA1, () => currentDbContext().kind),
      currentDbContext().kind,
    ]);
    expect(kinds).toEqual(['user', 'tenant', 'user']);
  });

  it('validates before fn runs: refused contexts never call it', () => {
    let called = false;
    const fn = () => (called = true);
    expect(() => continueInDbContext({ ...tenantA1 }, fn)).toThrow(DbContextError);
    expect(() => continueInDbContext(user1, () => continueInDbContext(tenantB1, fn))).not.toThrow();
    expect(() => continueInDbContext(user1, () => continueInDbContext(user2, fn))).toThrow(
      /cannot switch to another user/,
    );
    expect(() => continueInDbContext(tenantA1, () => continueInDbContext(tenantB1, fn))).toThrow(
      /another organization/,
    );
    called = false;
    expect(() => continueInDbContext(tenantA1, () => continueInDbContext(tenantB1, fn))).toThrow();
    expect(called).toBe(false);
  });

  it('concurrent continuations stay apart', async () => {
    const run = (context: DbContext, delay: number) =>
      continueInDbContext(context, async () => {
        await new Promise((resolve) => setTimeout(resolve, delay));
        return currentDbContext();
      });
    const results = await Promise.all([run(tenantA1, 10), run(tenantB1, 1), run(user2, 5)]);
    expect(results).toEqual([tenantA1, tenantB1, user2]);
  });
});
