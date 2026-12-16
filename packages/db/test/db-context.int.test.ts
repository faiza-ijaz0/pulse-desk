import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPrismaClient,
  runTransaction,
  type Database,
  type DbContextOptions,
} from '../src/client.ts';
import {
  DbContextError,
  DbContextViolationError,
  dbContext,
  runWithDbContext,
  type DbContext,
  type DbContextViolation,
} from '../src/db-context.ts';
import { postgresErrorCode, prismaErrorCode } from '../src/errors.ts';
import { Prisma } from '../src/generated/prisma/client.ts';
import type { TenantScopeViolation } from '../src/tenant-guard.ts';
import { ownerConnectionString, runtimeConnection } from './rls-harness.ts';

/**
 * The database context on the real client (Phase 3, M2.1), connected as the restricted runtime
 * role. For this file only, "Tag" carries the planned fail-closed tenant policy (added in
 * beforeAll, removed in afterAll), so scoping is observed through PostgreSQL itself. The full
 * shadow-RLS gate over every tenant table is a separate, later step (M2.6).
 */
const runtime = runtimeConnection();
const POLICY = 'm21_db_context_tag';

const orgA = randomUUID();
const orgB = randomUUID();
const userA = randomUUID();
const tenantA = dbContext.tenant(orgA, userA);
const tenantB = dbContext.tenant(orgB, null);
const owner = new pg.Client({ connectionString: ownerConnectionString() });
const clients: Database[] = [];

function client(
  max: number,
  /** null: an inert client, as every caller creates today. */
  mode: DbContextOptions | null = { apply: 'on', violations: 'enforce' },
): Database {
  const db = createPrismaClient({
    connectionString: runtime!.url,
    tenantGuard: false, // scoping here is PostgreSQL's (RLS), not the guard's
    maxConnections: max,
    ...(mode !== null && { dbContext: mode }),
  });
  clients.push(db);
  return db;
}

const inScope = <T>(context: DbContext, fn: () => Promise<T> | T) => runWithDbContext(context, fn);

/** The connection's own state, read in a system context (which applies no settings). */
async function connectionState(db: Database) {
  const [row] = await runWithDbContext(
    dbContext.system('health'),
    () => db.$queryRaw<{ org: string | null; user: string | null; pid: number; timeout: string }[]>`
      SELECT current_setting('app.org_id', true) AS org, current_setting('app.user_id', true) AS "user",
             pg_backend_pid() AS pid, current_setting('statement_timeout') AS timeout`,
  );
  return { org: row!.org ?? '', user: row!.user ?? '', pid: row!.pid, timeout: row!.timeout };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    if (error instanceof DbContextViolationError) return 'context-violation';
    if (error instanceof DbContextError) return 'context-error';
    return `${prismaErrorCode(error) ?? 'none'}/${postgresErrorCode(error) ?? 'none'}`;
  }
}

const xid = (tx: { $queryRaw: Database['$queryRaw'] }) =>
  tx.$queryRaw<{ xid: string }[]>`SELECT txid_current()::text AS xid`.then((rows) => rows[0]!.xid);

describe.skipIf(!runtime)('database context (runtime role, RLS on "Tag" in this file)', () => {
  beforeAll(async () => {
    await owner.connect();
    await owner.query(
      `INSERT INTO "Organization" ("id", "name", "slug", "updatedAt")
       VALUES ($1, 'Context A', $3, now()), ($2, 'Context B', $4, now())`,
      [orgA, orgB, `ctx-a-${orgA.slice(0, 8)}`, `ctx-b-${orgB.slice(0, 8)}`],
    );
    await owner.query(
      `INSERT INTO "Tag" ("id", "organizationId", "name")
       VALUES (gen_random_uuid(), $1, 'a1'), (gen_random_uuid(), $1, 'a2'), (gen_random_uuid(), $2, 'b1')`,
      [orgA, orgB],
    );
    await owner.query(`ALTER TABLE "Tag" ENABLE ROW LEVEL SECURITY`);
    await owner.query(
      `CREATE POLICY ${POLICY} ON "Tag"
         USING ("organizationId" = NULLIF(current_setting('app.org_id', true), '')::uuid)
         WITH CHECK ("organizationId" = NULLIF(current_setting('app.org_id', true), '')::uuid)`,
    );
  });

  afterAll(async () => {
    await Promise.all(clients.map((db) => db.$disconnect()));
    try {
      await owner.query(`DROP POLICY IF EXISTS ${POLICY} ON "Tag"`);
      await owner.query(`ALTER TABLE "Tag" DISABLE ROW LEVEL SECURITY`);
      await owner.query(`DELETE FROM "Organization" WHERE "id" IN ($1, $2)`, [orgA, orgB]);
    } finally {
      await owner.end();
    }
  });

  describe('standalone operations', () => {
    it('scope model reads to the context', async () => {
      const db = client(2);
      expect(await inScope(tenantA, () => db.tag.findMany())).toHaveLength(2);
      expect(await inScope(tenantB, () => db.tag.findMany())).toHaveLength(1);
    });

    it('scope raw reads, applying both settings for that query only', async () => {
      const db = client(1);
      const rows = await inScope(
        tenantA,
        () => db.$queryRaw<{ name: string; org: string; user: string }[]>`
          SELECT "name", current_setting('app.org_id', true) AS org,
                 current_setting('app.user_id', true) AS "user"
          FROM "Tag" ORDER BY "name"`,
      );
      expect(rows.map((r) => [r.name, r.org, r.user])).toEqual([
        ['a1', orgA, userA],
        ['a2', orgA, userA],
      ]);
      expect(await connectionState(db)).toMatchObject({ org: '', user: '' });
    });

    it('a user context sets app.user_id only; a system context sets nothing', async () => {
      const db = client(1);
      const asUser = await inScope(
        dbContext.user(userA),
        () => db.$queryRaw<{ org: string; user: string }[]>`
          SELECT current_setting('app.org_id', true) AS org, current_setting('app.user_id', true) AS "user"`,
      );
      expect(asUser).toEqual([{ org: '', user: userA }]);
      const asSystem = await inScope(
        dbContext.system('jobs'),
        () => db.$queryRaw<{ tags: number }[]>`SELECT count(*)::int AS tags FROM "Tag"`,
      );
      expect(asSystem).toEqual([{ tags: 0 }]); // nothing applied: the policy fails closed
    });

    it('run nested relation reads inside the same wrapped transaction', async () => {
      const db = client(2);
      const read = (context: DbContext) =>
        inScope(context, () =>
          db.organization.findUnique({ where: { id: orgA }, include: { tags: true } }),
        );
      expect((await read(tenantA))?.tags).toHaveLength(2);
      expect((await read(tenantB))?.tags).toHaveLength(0); // org A's row, but B's context
    });

    it('apply the policy to nested writes, in the context organization only', async () => {
      const db = client(2);
      const name = `nested-${randomUUID().slice(0, 6)}`;
      const updated = await inScope(tenantA, () =>
        db.organization.update({
          where: { id: orgA },
          data: { tags: { create: { name } } },
          include: { tags: true },
        }),
      );
      expect(updated.tags.map((t) => t.name)).toContain(name);
      expect(
        await codeOf(
          inScope(tenantA, () => db.tag.create({ data: { organizationId: orgB, name: 'x' } })),
        ),
      ).not.toBe('ok');
      await owner.query(`DELETE FROM "Tag" WHERE "name" = $1`, [name]);
    });
  });

  describe('missing context', () => {
    it('enforce mode refuses tenant models and raw SQL without a scope; context-free models run', async () => {
      const db = client(1);
      expect(await codeOf(db.tag.findMany())).toBe('context-violation');
      expect(await codeOf(db.$queryRaw`SELECT 1`)).toBe('context-violation');
      expect(
        await codeOf(db.user.findFirst({ select: { memberships: { select: { role: true } } } })),
      ).toBe('context-violation');
      expect(await codeOf(db.session.count())).toBe('ok');
      expect(await codeOf(db.user.findFirst({ select: { id: true } }))).toBe('ok');
    });

    it('enforce mode rejects a lazy promise awaited outside its scope', async () => {
      const db = client(1);
      let escaped: Promise<unknown> | undefined;
      await inScope(tenantA, () => {
        escaped = db.tag.findMany(); // created in the scope, not awaited in it
      });
      expect(await codeOf(escaped!)).toBe('context-violation');
      // The scope helper awaits what it is given, so returning the promise is safe.
      expect(await inScope(tenantA, () => db.tag.findMany())).toHaveLength(2);
    });

    it('log mode reports the violation and runs the query (the policy then fails closed)', async () => {
      const violations: DbContextViolation[] = [];
      const db = client(1, {
        apply: 'on',
        violations: 'log',
        onViolation: (v) => violations.push(v),
      });
      expect(await db.tag.findMany()).toEqual([]);
      expect(violations).toEqual([
        {
          model: 'Tag',
          operation: 'findMany',
          contextKind: 'none',
          reason: 'needs a tenant context',
        },
      ]);
    });

    it('apply off + log (the production M2 setting): nothing applied, violations still reported', async () => {
      const violations: DbContextViolation[] = [];
      const db = client(1, {
        apply: 'off',
        violations: 'log',
        onViolation: (v) => violations.push(v),
      });
      expect(await inScope(tenantA, () => db.tag.findMany())).toEqual([]); // not applied
      expect(violations).toEqual([]);
      await db.tag.findMany();
      expect(violations.map((v) => v.contextKind)).toEqual(['none']);
      const inside = await inScope(tenantA, () =>
        db.$transaction(
          (tx) => tx.$queryRaw<{ org: string | null }[]>`
            SELECT current_setting('app.org_id', true) AS org`,
        ),
      );
      expect(inside[0]!.org ?? '').toBe('');
    });
  });

  describe('interactive transactions', () => {
    it('a direct $transaction is one real transaction with the context (pins Prisma`s transaction marker)', async () => {
      const db = client(2);
      const result = await inScope(tenantA, () =>
        db.$transaction(async (tx) => {
          const first = await xid(tx);
          const tags = await tx.tag.findMany();
          const second = await xid(tx);
          // The outer client inside the callback: its own transaction, still in the context.
          const outerTags = await db.tag.findMany();
          const outer = await xid(db);
          return {
            same: first === second,
            tags: tags.length,
            outerTags: outerTags.length,
            outer,
            first,
          };
        }),
      );
      expect(result).toMatchObject({ same: true, tags: 2, outerTags: 2 });
      expect(result.outer).not.toBe(result.first);
    });

    it('the context ends with COMMIT and with ROLLBACK', async () => {
      const db = client(1);
      await inScope(tenantA, () => db.$transaction((tx) => tx.tag.count()));
      expect(await connectionState(db)).toMatchObject({ org: '', user: '' });
      expect(
        await codeOf(
          inScope(tenantA, () =>
            db.$transaction(async (tx) => {
              await tx.tag.count();
              throw new Error('roll back');
            }),
          ),
        ),
      ).toBe('none/none');
      expect(await connectionState(db)).toMatchObject({ org: '', user: '' });
    });

    it('the context cannot change inside a transaction', async () => {
      const db = client(1);
      const outcome = await codeOf(
        inScope(tenantA, () => db.$transaction(() => runWithDbContext(tenantB, () => 'switched'))),
      );
      expect(outcome).toBe('context-error'); // refused before any query runs
    });
  });

  describe('batch transactions', () => {
    it('are scoped, one transaction, and return only the caller`s results', async () => {
      const db = client(2);
      const results = await inScope(tenantA, () =>
        db.$transaction([
          db.tag.findMany(),
          db.tag.count(),
          db.$queryRaw<{ xid: string }[]>`SELECT txid_current()::text AS xid`,
          db.$queryRaw<{ xid: string }[]>`SELECT txid_current()::text AS xid`,
        ]),
      );
      expect(results).toHaveLength(4);
      const [tags, count, x1, x2] = results;
      expect([tags.length, count]).toEqual([2, 2]);
      expect(x1[0]!.xid).toBe(x2[0]!.xid);
    });

    it('are refused without a context in enforce mode', async () => {
      const db = client(1);
      expect(await codeOf(db.$transaction([db.tag.count()]))).toBe('context-violation');
    });
  });

  describe('transaction characteristics and ordering', () => {
    it('Repeatable Read + READ ONLY + SET LOCAL timeouts, then the context, all hold', async () => {
      const db = client(1);
      const state = await inScope(tenantA, () =>
        runTransaction(
          db,
          async (tx) => {
            const [row] = await tx.$queryRaw<
              { iso: string; ro: string; stmt: string; lock: string; org: string }[]
            >`
              SELECT current_setting('transaction_isolation') AS iso,
                     current_setting('transaction_read_only') AS ro,
                     current_setting('statement_timeout') AS stmt,
                     current_setting('lock_timeout') AS lock,
                     current_setting('app.org_id', true) AS org`;
            const tags = (await tx.tag.findMany()).length;
            const write = await codeOf(tx.$executeRaw`UPDATE "Tag" SET "color" = 'x'`);
            return { ...row, tags, write };
          },
          {
            isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
            readOnly: true,
            statementTimeoutMs: 1_500,
            lockTimeoutMs: 250,
          },
        ),
      );
      expect(state).toEqual({
        iso: 'repeatable read',
        ro: 'on',
        stmt: '1500ms',
        lock: '250ms',
        org: orgA,
        tags: 2,
        write: 'P2010/25006',
      });
    });

    it('a statement timeout is enforced, and settings and context reset afterwards', async () => {
      const db = client(1);
      const outcome = await codeOf(
        inScope(tenantA, () =>
          runTransaction(
            db,
            async (tx) => {
              await tx.$executeRaw`SELECT pg_sleep(0.5)`;
            },
            { statementTimeoutMs: 100 },
          ),
        ),
      );
      expect(outcome).toBe('P2010/57014');
      expect(await connectionState(db)).toMatchObject({ org: '', timeout: '0' });
    });

    it('existing callback-level statements keep working (dashboard and pause-gate shapes)', async () => {
      const db = client(1);
      const dashboard = await inScope(tenantA, () =>
        db.$transaction(
          async (tx) => {
            await tx.$executeRaw`SET TRANSACTION READ ONLY`; // as dashboard.repository.ts does
            const [row] = await tx.$queryRaw<{ iso: string; ro: string }[]>`
              SELECT current_setting('transaction_isolation') AS iso,
                     current_setting('transaction_read_only') AS ro`;
            return { ...row, tags: (await tx.tag.findMany()).length };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
        ),
      );
      expect(dashboard).toEqual({ iso: 'repeatable read', ro: 'on', tags: 2 });

      const pauseGate = await inScope(tenantA, () =>
        db.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '250ms'`); // as the pause gate does
            await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '1500ms'`);
            await tx.$executeRawUnsafe(`SET LOCAL idle_in_transaction_session_timeout = '5000ms'`);
            const [row] = await tx.$queryRaw<
              { lock: string; stmt: string; idle: string; org: string }[]
            >`
              SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS stmt,
                     current_setting('idle_in_transaction_session_timeout') AS idle,
                     current_setting('app.org_id', true) AS org`;
            return row;
          },
          { isolationLevel: 'ReadCommitted' },
        ),
      );
      expect(pauseGate).toEqual({ lock: '250ms', stmt: '1500ms', idle: '5s', org: orgA });
    });

    it('under Repeatable Read, the snapshot starts at the context statement', async () => {
      const db = client(1);
      const name = `late-${randomUUID().slice(0, 6)}`;
      const sawLateRow = await inScope(tenantA, () =>
        db.$transaction(
          async (tx) => {
            await owner.query(
              `INSERT INTO "Tag" ("id", "organizationId", "name") VALUES (gen_random_uuid(), $1, $2)`,
              [orgA, name],
            );
            return (await tx.tag.findMany()).some((t) => t.name === name);
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
        ),
      );
      expect(sawLateRow).toBe(false); // committed after the settings statement took the snapshot
      await owner.query(`DELETE FROM "Tag" WHERE "name" = $1`, [name]);
    });
  });

  describe('retries and connection reuse', () => {
    const attemptOnce = (db: Database, attempt: number, observed: string[]) =>
      db.$transaction(async (tx) => {
        const [row] = await tx.$queryRaw<{ org: string }[]>`
          SELECT current_setting('app.org_id', true) AS org`;
        observed.push(`attempt ${attempt}: ${row!.org}`);
        if (attempt === 1) {
          await tx.$executeRawUnsafe(
            `DO $$ BEGIN RAISE EXCEPTION 'retry me' USING ERRCODE = 'serialization_failure'; END $$`,
          );
        }
        return tx.tag.count();
      });

    it('a retry inside the scope (as withTransactionRetry will run in a request) gets the context again', async () => {
      const db = client(1);
      const observed: string[] = [];
      const count = await inScope(tenantA, async () => {
        for (let attempt = 1; ; attempt++) {
          try {
            return await attemptOnce(db, attempt, observed);
          } catch (error) {
            if (attempt >= 3 || postgresErrorCode(error) !== '40001') throw error;
          }
        }
      });
      expect(count).toBe(2);
      expect(observed).toEqual([`attempt 1: ${orgA}`, `attempt 2: ${orgA}`]);
    });

    it('between attempts, the pooled connection carries no context', async () => {
      const db = client(1);
      const observed: string[] = [];
      let count: number | undefined;
      // Each attempt enters the scope; the probe runs outside it (a tenant scope may not
      // enter the probe's system context, by design).
      for (let attempt = 1; count === undefined; attempt++) {
        try {
          count = await inScope(tenantA, () => attemptOnce(db, attempt, observed));
        } catch (error) {
          if (attempt >= 3 || postgresErrorCode(error) !== '40001') throw error;
          observed.push(`between: ${(await connectionState(db)).org}`);
        }
      }
      expect(count).toBe(2);
      expect(observed).toEqual([`attempt 1: ${orgA}`, 'between: ', `attempt 2: ${orgA}`]);
    });

    it('a tenant scope refuses to enter a system context (the probe above stays outside)', async () => {
      const db = client(1);
      expect(await codeOf(inScope(tenantA, () => connectionState(db)))).toBe('context-error');
    });

    it('a pool of one never carries a context over: tenants alternate, failures included', async () => {
      const db = client(1);
      const pids = new Set<number>();
      for (let round = 0; round < 20; round++) {
        const context = round % 2 === 0 ? tenantA : tenantB;
        const expected = context === tenantA ? 2 : 1;
        expect(await inScope(context, () => db.tag.count())).toBe(expected);
        expect(await inScope(context, () => db.$transaction((tx) => tx.tag.count()))).toBe(
          expected,
        );
        if (round % 5 === 0) {
          const org = context === tenantA ? orgA : orgB;
          const failures = await inScope(context, async () => [
            await codeOf(
              db.tag.create({ data: { organizationId: org, name: org === orgA ? 'a1' : 'b1' } }),
            ),
            await codeOf(db.$transaction((tx) => tx.$executeRawUnsafe('SELECT 1/0'))),
            await codeOf(
              db.$transaction((tx) =>
                tx.$executeRawUnsafe(
                  `DO $$ BEGIN RAISE EXCEPTION 'x' USING ERRCODE = 'serialization_failure'; END $$`,
                ),
              ),
            ),
          ]);
          expect(failures).toEqual(['P2002/23505', 'P2010/22012', 'P2010/40001']);
        }
        const state = await connectionState(db);
        pids.add(state.pid);
        expect(state).toMatchObject({ org: '', user: '' });
      }
      expect(pids.size).toBe(1);
    });

    it('concurrent scopes on a small pool each see only their own organization', async () => {
      const db = client(4);
      const results = await Promise.all(
        Array.from({ length: 40 }, (_, i) => {
          const [context, org] = i % 3 === 0 ? [tenantB, orgB] : [tenantA, orgA];
          return inScope(context, async () => {
            const rows = [
              ...(await db.tag.findMany({ select: { organizationId: true } })),
              ...(await db.$transaction(async (tx) => {
                await tx.$executeRaw`SELECT pg_sleep(0.01)`;
                return tx.tag.findMany({ select: { organizationId: true } });
              })),
              ...(await db.$queryRaw<{ organizationId: string }[]>`
                SELECT "organizationId" FROM "Tag"`),
              ...(
                await db.$transaction([db.tag.findMany({ select: { organizationId: true } })])
              )[0],
            ];
            return rows.length > 0 && rows.every((row) => row.organizationId === org);
          });
        }),
      );
      expect(results.every(Boolean)).toBe(true);
    });
  });

  describe('an inert client (no dbContext option: every existing caller today)', () => {
    it('applies nothing, checks nothing, and keeps one transaction per $transaction', async () => {
      const db = client(1, null);
      expect(await db.tag.findMany()).toEqual([]); // no context needed, none applied
      expect(await inScope(tenantA, () => db.tag.findMany())).toEqual([]);
      const inside = await db.$transaction(async (tx) => ({
        first: await xid(tx),
        second: await xid(tx),
        org: (
          await tx.$queryRaw<{ org: string | null }[]>`
            SELECT current_setting('app.org_id', true) AS org`
        )[0]!.org,
      }));
      expect(inside.first).toBe(inside.second);
      expect(inside.org ?? '').toBe('');
      const [tags, count] = await db.$transaction([db.tag.findMany(), db.tag.count()]);
      expect([tags.length, count]).toEqual([0, 0]);
    });
  });

  describe('standalone enforcement (M2.3)', () => {
    it('all four raw methods run with the context applied (RLS sees it)', async () => {
      const db = client(1);
      const touch = (context: DbContext) =>
        inScope(context, async () => [
          await db.$executeRaw`UPDATE "Tag" SET "color" = "color" WHERE "name" = 'a1'`,
          await db.$executeRawUnsafe(`UPDATE "Tag" SET "color" = "color" WHERE "name" = $1`, 'a1'),
          (await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "Tag"`)[0]!.n,
          (
            await db.$queryRawUnsafe<{ org: string }[]>(
              `SELECT current_setting('app.org_id', true) AS org`,
            )
          )[0]!.org,
        ]);
      expect(await touch(tenantA)).toEqual([1, 1, 2, orgA]);
      expect(await touch(tenantB)).toEqual([0, 0, 1, orgB]); // org A's row is invisible to B
    });

    it('enforce: all four raw methods are refused without a context', async () => {
      const db = client(1);
      expect([
        await codeOf(db.$queryRaw`SELECT 1`),
        await codeOf(db.$executeRaw`SELECT 1`),
        await codeOf(db.$queryRawUnsafe('SELECT 1')),
        await codeOf(db.$executeRawUnsafe('SELECT 1')),
      ]).toEqual(Array(4).fill('context-violation'));
    });

    it('relations are checked wherever the arguments name them', async () => {
      const db = client(1);
      const asUser = dbContext.user(userA);
      expect([
        // A user context: memberships and organizations, but no tenant data through them.
        await codeOf(inScope(asUser, () => db.membership.findMany({ where: { userId: userA } }))),
        await codeOf(
          inScope(asUser, () =>
            db.membership.findMany({ where: { assignedTickets: { some: {} } } }),
          ),
        ),
        await codeOf(inScope(asUser, () => db.organization.findMany({ include: { tags: true } }))),
        // No context: context-free models, but no secured relation, even in a filter.
        await codeOf(db.session.count({ where: { user: { is: { memberships: { some: {} } } } } })),
        await codeOf(db.user.count({ orderBy: { memberships: { _count: 'desc' } } })),
      ]).toEqual([
        'ok',
        'context-violation',
        'context-violation',
        'context-violation',
        'context-violation',
      ]);
    });

    it('a nested write into a tenant table from a context-free model is refused before it runs', async () => {
      const db = client(1);
      const email = `m23-${randomUUID().slice(0, 8)}@example.invalid`;
      const outcome = await codeOf(
        db.user.create({
          data: {
            email,
            name: 'Nested',
            passwordHash: 'x',
            memberships: { create: { organizationId: orgA, role: 'OWNER' } },
          },
        }),
      );
      expect(outcome).toBe('context-violation');
      const { rowCount } = await owner.query(`SELECT 1 FROM "User" WHERE "email" = $1`, [email]);
      expect(rowCount).toBe(0);
    });

    it('a transaction without a context is refused too (inside it, each operation is checked)', async () => {
      const db = client(1);
      expect(await codeOf(db.$transaction((tx) => tx.tag.findMany()))).toBe('context-violation');
      // In a tenant context, the same transaction may read through any relation.
      const tags = await inScope(tenantA, () =>
        db.$transaction((tx) =>
          tx.organization.findUnique({ where: { id: orgA }, include: { tags: true } }),
        ),
      );
      expect(tags?.tags).toHaveLength(2);
    });

    it('a hand-made context object is refused before any query', async () => {
      const db = client(1);
      const forged = { kind: 'tenant', organizationId: orgA, userId: null } as unknown as DbContext;
      expect(await codeOf(inScope(forged, () => db.tag.findMany()))).toBe('context-error');
    });

    it('log mode returns exactly what an inert client returns, and reports the violations', async () => {
      const violations: DbContextViolation[] = [];
      const logging = client(1, {
        apply: 'off',
        violations: 'log',
        onViolation: (v) => violations.push(v),
      });
      const inert = client(1, null);
      const read = (db: Database) =>
        db.organization.findMany({
          where: { id: { in: [orgA, orgB] } },
          orderBy: { name: 'asc' },
          select: { name: true, _count: { select: { tags: true } } },
        });
      const counts = (db: Database) =>
        db.$queryRaw<
          { n: number }[]
        >`SELECT count(*)::int AS n FROM "Organization" WHERE "id" IN (${orgA}::uuid, ${orgB}::uuid)`;
      expect(await read(logging)).toEqual(await read(inert));
      expect(await counts(logging)).toEqual(await counts(inert));
      expect(violations.map((v) => `${v.model ?? 'raw'}.${v.operation}: ${v.reason}`)).toEqual([
        'Organization.findMany: needs a tenant context',
        'raw.$queryRaw: is raw SQL without a database context',
      ]);
    });

    it('tenant guard log mode: detects the unscoped query, reports names only, result unchanged', async () => {
      const seen: TenantScopeViolation[] = [];
      const guarded = createPrismaClient({
        connectionString: runtime!.url,
        tenantGuard: 'log',
        onTenantScopeViolation: (v) => seen.push(v),
        maxConnections: 1,
      });
      clients.push(guarded);
      const inert = client(1, null);
      const unscoped = (db: Database) => db.membership.count({ where: { role: 'OWNER' } });
      expect(await unscoped(guarded)).toBe(await unscoped(inert));
      expect(seen).toEqual([
        { model: 'Membership', operation: 'count', reason: 'is missing organizationId in `where`' },
      ]);
      // A scoped query reports nothing.
      await guarded.membership.count({ where: { organizationId: orgA } });
      expect(seen).toHaveLength(1);
    });
  });
});
