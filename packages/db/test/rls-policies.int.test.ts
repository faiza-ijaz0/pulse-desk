import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyShadowRls, removeShadowRls } from '../src/testing.ts';
import {
  TENANT_TABLES,
  ownerConnectionString,
  runtimeConnection,
  sqlState,
} from './rls-harness.ts';

/**
 * The shadow RLS policies (prisma/rls/policies.sql; Phase 3, M2.6 Stage A) on the real,
 * migrated tables, for the restricted runtime role.
 *
 * The owner builds two organizations with one row (or more) in every tenant table and
 * applies the policies; every probe then runs as the runtime role, in one transaction that
 * sets the context the way the application does (transaction-local app.org_id and
 * app.user_id) and is always rolled back, so the fixtures never change. The owner bypasses
 * RLS (no FORCE), which is how the fixtures are made and checked.
 *
 * Contexts, as PostgreSQL sees them (packages/db/src/db-context.ts, settingsFor): a tenant
 * context sets app.org_id (and app.user_id for a request); a user context sets app.user_id
 * only; no context and every system operation set nothing.
 */
const runtime = runtimeConnection();
const INSUFFICIENT_PRIVILEGE = '42501'; // also "new row violates row-level security policy"
const INVALID_TEXT_REPRESENTATION = '22P02';

const TABLES = Object.keys(TENANT_TABLES);
const APPEND_ONLY = new Set(['AuditLog', 'OrganizationDeletion']);
const CONTEXT_FREE = ['User', 'Session', 'SlaPauseGate', 'JobSchedule', 'JobRun'];

const q = (name: string) => `"${name}"`;
const keyOf = (table: string) => q(TENANT_TABLES[table]!);

type Context = { org?: string; user?: string };

let owner: pg.Client;
let client: pg.Client;

const A = randomUUID();
const B = randomUUID();
/** A member of A (owner) and of B (agent). */
const both = randomUUID();
/** A member of B only. */
const onlyB = randomUUID();
const createdOrgs = [A, B];

type Fixture = { team: string; customer: string; policy: string; ticket: string; tag: string };
const fixtures = new Map<string, Fixture>();

/** One organization with a row in every tenant table, made by the owner (who bypasses RLS). */
async function seedOrganization(org: string, members: string[]): Promise<Fixture> {
  const f: Fixture = {
    team: randomUUID(),
    customer: randomUUID(),
    policy: randomUUID(),
    ticket: randomUUID(),
    tag: randomUUID(),
  };
  const run = (sql: string, values: unknown[]) => owner.query(sql, values);
  await run(
    `INSERT INTO "Organization" ("id", "name", "slug", "updatedAt") VALUES ($1, 'RLS fixture', $2, now())`,
    [org, `rls-${org}`],
  );
  for (const [index, user] of members.entries()) {
    await run(
      `INSERT INTO "Membership" ("id", "organizationId", "userId", "role") VALUES ($1, $2, $3, $4)`,
      [randomUUID(), org, user, index === 0 ? 'OWNER' : 'AGENT'],
    );
  }
  await run(
    `INSERT INTO "Invitation" ("id", "organizationId", "email", "role", "tokenHash", "expiresAt")
     VALUES ($1, $2, $3, 'AGENT', $4, now() + interval '1 day')`,
    [randomUUID(), org, `invitee-${org}@example.test`, randomBytes(32).toString('hex')],
  );
  await run(
    `INSERT INTO "Team" ("id", "organizationId", "name", "updatedAt") VALUES ($1, $2, 'Team', now())`,
    [f.team, org],
  );
  await run(`INSERT INTO "TeamMember" ("organizationId", "teamId", "userId") VALUES ($1, $2, $3)`, [
    org,
    f.team,
    members[0],
  ]);
  await run(
    `INSERT INTO "Customer" ("id", "organizationId", "email", "updatedAt") VALUES ($1, $2, $3, now())`,
    [f.customer, org, `customer-${org}@example.test`],
  );
  await run(
    `INSERT INTO "SlaPolicy" ("id", "organizationId", "name", "updatedAt") VALUES ($1, $2, 'Policy', now())`,
    [f.policy, org],
  );
  await run(
    `INSERT INTO "SlaTarget" ("id", "organizationId", "slaPolicyId", "priority", "firstResponseMinutes", "resolutionMinutes")
     VALUES ($1, $2, $3, 'NORMAL', 60, 480)`,
    [randomUUID(), org, f.policy],
  );
  await run(
    `INSERT INTO "Ticket" ("id", "organizationId", "number", "subject", "customerId", "updatedAt")
     VALUES ($1, $2, 1, 'RLS fixture', $3, now())`,
    [f.ticket, org, f.customer],
  );
  await run(
    `INSERT INTO "Message" ("id", "organizationId", "ticketId", "authorType", "body")
     VALUES ($1, $2, $3, 'SYSTEM', 'RLS fixture')`,
    [randomUUID(), org, f.ticket],
  );
  await run(`INSERT INTO "Tag" ("id", "organizationId", "name") VALUES ($1, $2, 'tag')`, [
    f.tag,
    org,
  ]);
  await run(`INSERT INTO "TicketTag" ("organizationId", "ticketId", "tagId") VALUES ($1, $2, $3)`, [
    org,
    f.ticket,
    f.tag,
  ]);
  await run(
    `INSERT INTO "TicketEvent" ("id", "organizationId", "ticketId", "actorType", "type")
     VALUES ($1, $2, $3, 'SYSTEM', 'CREATED')`,
    [randomUUID(), org, f.ticket],
  );
  await run(
    `INSERT INTO "AuditLog" ("id", "organizationId", "action") VALUES ($1, $2, 'rls.fixture')`,
    [randomUUID(), org],
  );
  // Append-only: this tombstone stays (keyed to a random organization ID) until the next reset.
  await run(
    `INSERT INTO "OrganizationDeletion" ("id", "organizationId", "slug", "deletedByUserId", "memberCount", "ticketCount", "customerCount")
     VALUES ($1, $2, $3, $4, 0, 0, 0)`,
    [randomUUID(), org, `rls-${org}`, members[0]],
  );
  return f;
}

/** Runs `work` as the runtime role in one transaction with `context` set, then rolls back. */
async function inContext<T>(context: Context | null, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    if (context !== null) {
      await client.query(
        `SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)`,
        [context.org ?? '', context.user ?? ''],
      );
    }
    return await work();
  } finally {
    await client.query('ROLLBACK');
  }
}

const rowCount = async (sql: string, values: unknown[] = []) =>
  (await client.query(sql, values)).rowCount ?? 0;

const countWhere = async (table: string, org: string) =>
  Number(
    (
      await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM ${q(table)} WHERE ${keyOf(table)} = $1`,
        [org],
      )
    ).rows[0]!.n,
  );

/** One of `org`'s rows of `table`, as JSON, read by the owner. */
async function rowOf(table: string, org: string): Promise<Record<string, unknown>> {
  const { rows } = await owner.query<{ row: Record<string, unknown> }>(
    `SELECT to_jsonb(t) AS row FROM ${q(table)} t WHERE ${keyOf(table)} = $1 LIMIT 1`,
    [org],
  );
  return rows[0]!.row;
}

/**
 * Inserts `row` (a full row of `table`) as the current role. RLS WITH CHECK is evaluated
 * before constraints and unique indexes, so an exact copy of an existing row still reports
 * the policy (42501) rather than a duplicate key.
 */
const insertRow = (table: string, row: Record<string, unknown>) =>
  client.query(
    `INSERT INTO ${q(table)} SELECT * FROM jsonb_populate_record(NULL::${q(table)}, $1::jsonb)`,
    [JSON.stringify(row)],
  );

/** Every row of A in every table, counted by the owner (for "nothing changed" checks). */
async function ownerCountsOfA(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of TABLES) {
    const { rows } = await owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM ${q(table)} WHERE ${keyOf(table)} = $1`,
      [A],
    );
    counts[table] = Number(rows[0]!.n);
  }
  return counts;
}

describe.skipIf(!runtime)('shadow RLS policies on the real tables (runtime role)', () => {
  let before: Record<string, number>;

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerConnectionString() });
    await owner.connect();
    for (const user of [both, onlyB]) {
      await owner.query(
        `INSERT INTO "User" ("id", "email", "passwordHash", "name", "updatedAt") VALUES ($1, $2, 'not-a-hash', 'RLS', now())`,
        [user, `rls-${user}@example.test`],
      );
    }
    fixtures.set(A, await seedOrganization(A, [both]));
    fixtures.set(B, await seedOrganization(B, [onlyB, both]));
    await applyShadowRls(runtime!.role);
    client = new pg.Client({ connectionString: runtime!.url });
    await client.connect();
    before = await ownerCountsOfA();
    for (const table of TABLES) expect({ table, n: before[table] }).toEqual({ table, n: 1 });
  });

  afterAll(async () => {
    await client.end();
    await removeShadowRls();
    // Organizations cascade to their rows (AuditLog's guard allows that); tombstones stay.
    await owner.query(`DELETE FROM "Organization" WHERE "id" = ANY($1::uuid[])`, [createdOrgs]);
    await owner.query(`DELETE FROM "User" WHERE "id" = ANY($1::uuid[])`, [[both, onlyB]]);
    await owner.end();
  });

  describe('catalog', () => {
    it('every tenant table has RLS enabled, not forced; the context-free tables have none', async () => {
      const { rows } = await owner.query<{ table: string; enabled: boolean; forced: boolean }>(
        `SELECT c.relname AS "table", c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
           FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r'`,
      );
      const byTable = new Map(rows.map((r) => [r.table, r]));
      for (const table of TABLES) {
        expect({ table, ...byTable.get(table) }).toEqual({ table, enabled: true, forced: false });
      }
      for (const table of CONTEXT_FREE) {
        expect({ table, ...byTable.get(table) }).toEqual({ table, enabled: false, forced: false });
      }
      // Nothing else in the schema has RLS.
      expect(
        rows
          .filter((r) => r.enabled)
          .map((r) => r.table)
          .sort(),
      ).toEqual([...TABLES].sort());
    });

    it('exactly the approved policies: permissive, for PUBLIC, on each table`s tenant key', async () => {
      const { rows } = await owner.query<{
        table: string;
        policy: string;
        cmd: string;
        permissive: string;
        roles: string[];
        qual: string | null;
        check: string | null;
      }>(
        `SELECT tablename AS "table", policyname AS policy, cmd, permissive, roles::text[] AS roles,
                qual, with_check AS "check"
           FROM pg_catalog.pg_policies WHERE schemaname = 'public'
          ORDER BY tablename, policyname`,
      );
      const expected: { table: string; policy: string; cmd: string }[] = [];
      for (const table of TABLES) {
        if (APPEND_ONLY.has(table)) {
          expected.push({ table, policy: 'pulsedesk_tenant_insert', cmd: 'INSERT' });
          expected.push({ table, policy: 'pulsedesk_tenant_select', cmd: 'SELECT' });
        } else {
          expected.push({ table, policy: 'pulsedesk_tenant', cmd: 'ALL' });
          if (table === 'Membership' || table === 'Organization') {
            expected.push({ table, policy: 'pulsedesk_user_select', cmd: 'SELECT' });
          }
        }
      }
      const sort = (list: { table: string; policy: string }[]) =>
        [...list].sort((x, y) => `${x.table}.${x.policy}`.localeCompare(`${y.table}.${y.policy}`));
      expect(sort(rows.map(({ table, policy, cmd }) => ({ table, policy, cmd })))).toEqual(
        sort(expected),
      );
      expect(rows).toHaveLength(19);

      for (const row of rows) {
        expect(row.permissive).toBe('PERMISSIVE');
        expect(row.roles).toEqual(['public']);
        const key = TENANT_TABLES[row.table]!;
        const tenantRule = `${key === 'id' ? 'id' : `"${key}"`} = pulsedesk_current_org_id()`;
        if (row.policy === 'pulsedesk_user_select') {
          expect(row.qual).toContain('pulsedesk_current_org_id() IS NULL');
          expect(row.qual).toContain('pulsedesk_current_user_id()');
          expect(row.check).toBeNull();
        } else if (row.cmd === 'INSERT') {
          expect(row.qual).toBeNull();
          expect(row.check).toContain(tenantRule);
        } else if (row.cmd === 'SELECT') {
          expect(row.qual).toContain(tenantRule);
          expect(row.check).toBeNull();
        } else {
          expect(row.qual).toContain(tenantRule);
          expect(row.check).toContain(tenantRule);
        }
      }
    });

    it('the helpers: owner-owned, STABLE, not SECURITY DEFINER, callable by the runtime role only', async () => {
      const { rows } = await owner.query<{
        name: string;
        mine: boolean;
        definer: boolean;
        volatility: string;
        publicExecute: boolean;
        runtimeExecute: boolean;
      }>(
        `SELECT p.proname AS name, p.proowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user) AS mine,
                p.prosecdef AS definer, p.provolatile AS volatility,
                has_function_privilege('public', p.oid, 'EXECUTE') AS "publicExecute",
                has_function_privilege($1, p.oid, 'EXECUTE') AS "runtimeExecute"
           FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND p.proname LIKE 'pulsedesk\\_%' ORDER BY 1`,
        [runtime!.role],
      );
      expect(rows).toEqual(
        ['pulsedesk_current_org_id', 'pulsedesk_current_user_id'].map((name) => ({
          name,
          mine: true,
          definer: false,
          volatility: 's',
          publicExecute: false,
          runtimeExecute: true,
        })),
      );
    });

    it('the runtime role: no BYPASSRLS, no CREATE on public, owns no table', async () => {
      const { rows } = await client.query<Record<string, unknown>>(
        `SELECT r.rolbypassrls AS bypass,
                has_schema_privilege(current_user, 'public', 'CREATE') AS "createOnPublic",
                (SELECT count(*)::int FROM pg_catalog.pg_class c WHERE c.relowner = r.oid) AS owned
           FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`,
      );
      expect(rows[0]).toEqual({ bypass: false, createOnPublic: false, owned: 0 });
    });

    it('applying again is idempotent', async () => {
      const policies = async () =>
        (
          await owner.query<{ n: string }>(
            `SELECT count(*) AS n FROM pg_catalog.pg_policies WHERE schemaname = 'public'`,
          )
        ).rows[0]!.n;
      const once = await policies();
      await applyShadowRls(runtime!.role);
      expect(await policies()).toBe(once);
    });
  });

  describe('tenant context (A): its own rows, every command', () => {
    it('SELECT: each table shows A`s rows and none of B`s', async () => {
      await inContext({ org: A, user: both }, async () => {
        for (const table of TABLES) {
          const { rows } = await client.query<{ own: string; other: string }>(
            `SELECT count(*) FILTER (WHERE ${keyOf(table)} = $1) AS own,
                    count(*) FILTER (WHERE ${keyOf(table)} <> $1) AS other
               FROM ${q(table)}`,
            [A],
          );
          expect({ table, own: Number(rows[0]!.own), other: Number(rows[0]!.other) }).toEqual({
            table,
            own: 1,
            other: 0,
          });
        }
      });
    });

    it('INSERT: a new row of A in every table (and a new organization in its own context)', async () => {
      const f = fixtures.get(A)!;
      const newTag = randomUUID();
      const overrides: Record<string, Record<string, unknown>> = {
        Membership: { id: randomUUID(), userId: onlyB, role: 'AGENT' },
        Invitation: {
          id: randomUUID(),
          email: `second-invitee-${A}@example.test`,
          tokenHash: randomBytes(32).toString('hex'),
        },
        Team: { id: randomUUID(), name: 'Second team' },
        TeamMember: { teamId: f.team, userId: onlyB }, // after onlyB's membership above
        Customer: { id: randomUUID(), email: `second-${A}@example.test` },
        SlaPolicy: { id: randomUUID(), name: 'Second policy' },
        SlaTarget: { id: randomUUID(), priority: 'HIGH' },
        Ticket: { id: randomUUID(), number: 2 },
        Message: { id: randomUUID() },
        Tag: { id: newTag, name: 'second' },
        TicketTag: { tagId: newTag },
        TicketEvent: { id: randomUUID() },
        AuditLog: { id: randomUUID() },
        OrganizationDeletion: { id: randomUUID() },
      };
      await inContext({ org: A, user: both }, async () => {
        for (const table of TABLES.filter((t) => t !== 'Organization')) {
          const row = { ...(await rowOf(table, A)), ...overrides[table] };
          expect({ table, inserted: (await insertRow(table, row)).rowCount }).toEqual({
            table,
            inserted: 1,
          });
        }
      });
      // Registration (D2): the new organization's own ID is the tenant context.
      const created = randomUUID();
      await inContext({ org: created, user: both }, async () => {
        const row = { ...(await rowOf('Organization', A)), id: created, slug: `rls-${created}` };
        expect((await insertRow('Organization', row)).rowCount).toBe(1);
      });
      expect(await ownerCountsOfA()).toEqual(before); // rolled back
    });

    it('UPDATE: A`s rows; the append-only tables have no UPDATE policy (0 rows)', async () => {
      await inContext({ org: A, user: both }, async () => {
        for (const table of TABLES) {
          const key = keyOf(table);
          const updated = await rowCount(
            `UPDATE ${q(table)} SET ${key} = ${key} WHERE ${key} = $1`,
            [A],
          );
          expect({ table, updated }).toEqual({ table, updated: APPEND_ONLY.has(table) ? 0 : 1 });
        }
      });
    });

    it('DELETE: A`s rows, leaves first; the append-only tables 0 rows; the organization cascades', async () => {
      const order = [
        'TicketTag',
        'Message',
        'TicketEvent',
        'TeamMember',
        'Ticket',
        'SlaTarget',
        'SlaPolicy',
        'Tag',
        'Team',
        'Customer',
        'Invitation',
        'Membership',
        'AuditLog',
        'OrganizationDeletion',
        'Organization',
      ];
      expect([...order].sort()).toEqual([...TABLES].sort());
      await inContext({ org: A, user: both }, async () => {
        for (const table of order) {
          const deleted = await rowCount(`DELETE FROM ${q(table)} WHERE ${keyOf(table)} = $1`, [A]);
          expect({ table, deleted }).toEqual({ table, deleted: APPEND_ONLY.has(table) ? 0 : 1 });
        }
      });
      expect(await ownerCountsOfA()).toEqual(before); // rolled back
    });

    it('with the user set too, the user`s memberships elsewhere stay hidden', async () => {
      await inContext({ org: A, user: both }, async () => {
        const memberships = await client.query<{ organizationId: string }>(
          `SELECT "organizationId" FROM "Membership" WHERE "userId" = $1`,
          [both],
        );
        expect(memberships.rows.map((r) => r.organizationId)).toEqual([A]);
        const organizations = await client.query<{ id: string }>(`SELECT "id" FROM "Organization"`);
        expect(organizations.rows.map((r) => r.id)).toEqual([A]);
      });
    });
  });

  // The approved deny cases: no context and every system operation (PostgreSQL sees no
  // settings), cleared (empty) settings, a user context of someone who is not a member of A,
  // and another tenant's context.
  const denied: [string, Context | null][] = [
    ['no context, or a system operation (nothing set)', null],
    ['empty settings', { org: '', user: '' }],
    ['a user context, not a member of A', { user: onlyB }],
    ['another tenant (B)', { org: B, user: onlyB }],
  ];

  describe.each(denied)('denied: %s', (_label, context) => {
    it('SELECT finds none of A`s rows in any table', async () => {
      await inContext(context, async () => {
        for (const table of TABLES) {
          expect({ table, visible: await countWhere(table, A) }).toEqual({ table, visible: 0 });
        }
      });
    });

    it('INSERT of a row of A fails the policy (42501) in every table', async () => {
      for (const table of TABLES) {
        const row = await rowOf(table, A);
        const state = await inContext(context, () => sqlState(insertRow(table, row)));
        expect({ table, state }).toEqual({ table, state: INSUFFICIENT_PRIVILEGE });
      }
    });

    it('UPDATE reaches none of A`s rows in any table', async () => {
      await inContext(context, async () => {
        for (const table of TABLES) {
          const key = keyOf(table);
          const updated = await rowCount(
            `UPDATE ${q(table)} SET ${key} = ${key} WHERE ${key} = $1`,
            [A],
          );
          expect({ table, updated }).toEqual({ table, updated: 0 });
        }
      });
    });

    it('DELETE reaches none of A`s rows in any table', async () => {
      await inContext(context, async () => {
        for (const table of TABLES) {
          const deleted = await rowCount(`DELETE FROM ${q(table)} WHERE ${keyOf(table)} = $1`, [A]);
          expect({ table, deleted }).toEqual({ table, deleted: 0 });
        }
      });
      expect(await ownerCountsOfA()).toEqual(before);
    });
  });

  describe('another tenant (B) cannot move its own rows into A', () => {
    it('UPDATE … SET <tenant key> = A fails the policy; the append-only tables have no UPDATE', async () => {
      for (const table of TABLES) {
        const key = keyOf(table);
        const state = await inContext({ org: B, user: onlyB }, async () => {
          if (APPEND_ONLY.has(table)) {
            const moved = await rowCount(`UPDATE ${q(table)} SET ${key} = $1 WHERE ${key} = $2`, [
              A,
              B,
            ]);
            return moved === 0 ? 'no rows' : `moved ${moved}`;
          }
          return sqlState(
            client.query(`UPDATE ${q(table)} SET ${key} = $1 WHERE ${key} = $2`, [A, B]),
          );
        });
        expect({ table, state }).toEqual({
          table,
          state: APPEND_ONLY.has(table) ? 'no rows' : INSUFFICIENT_PRIVILEGE,
        });
      }
      expect(await ownerCountsOfA()).toEqual(before);
    });
  });

  describe('user context (app.user_id only)', () => {
    it('sees its own memberships and the organizations it belongs to, nothing else', async () => {
      await inContext({ user: both }, async () => {
        const memberships = await client.query<{ organizationId: string; userId: string }>(
          `SELECT "organizationId", "userId" FROM "Membership"`,
        );
        expect(memberships.rows.every((r) => r.userId === both)).toBe(true);
        expect(memberships.rows.map((r) => r.organizationId).sort()).toEqual([A, B].sort());
        const organizations = await client.query<{ id: string }>(`SELECT "id" FROM "Organization"`);
        expect(organizations.rows.map((r) => r.id).sort()).toEqual([A, B].sort());
        for (const table of TABLES.filter((t) => t !== 'Membership' && t !== 'Organization')) {
          const { rows } = await client.query<{ n: string }>(
            `SELECT count(*) AS n FROM ${q(table)}`,
          );
          expect({ table, visible: Number(rows[0]!.n) }).toEqual({ table, visible: 0 });
        }
      });
      await inContext({ user: onlyB }, async () => {
        const organizations = await client.query<{ id: string }>(`SELECT "id" FROM "Organization"`);
        expect(organizations.rows.map((r) => r.id)).toEqual([B]);
      });
    });

    it('may not write its own memberships or organizations', async () => {
      const ownMembership = (
        await owner.query<{ row: Record<string, unknown> }>(
          `SELECT to_jsonb(m) AS row FROM "Membership" m WHERE "organizationId" = $1 AND "userId" = $2`,
          [A, both],
        )
      ).rows[0]!.row;
      await inContext({ user: both }, async () => {
        expect(
          await rowCount(`UPDATE "Membership" SET "role" = "role" WHERE "userId" = $1`, [both]),
        ).toBe(0);
        expect(await rowCount(`UPDATE "Organization" SET "name" = "name"`)).toBe(0);
        expect(await rowCount(`DELETE FROM "Membership" WHERE "userId" = $1`, [both])).toBe(0);
        expect(await rowCount(`DELETE FROM "Organization"`)).toBe(0);
      });
      expect(
        await inContext({ user: both }, () =>
          sqlState(
            insertRow('Membership', { ...ownMembership, id: randomUUID(), organizationId: B }),
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
      expect(await ownerCountsOfA()).toEqual(before);
    });
  });

  describe('fail-closed settings', () => {
    it('a value that is not a UUID is an error, never a match', async () => {
      const state = await inContext({ org: 'not-a-uuid' }, () =>
        sqlState(client.query(`SELECT count(*) FROM "Ticket"`)),
      );
      expect(state).toBe(INVALID_TEXT_REPRESENTATION);
    });

    it('the settings end with the transaction: the next one on the same connection sees nothing', async () => {
      await inContext({ org: A, user: both }, async () => {
        expect(await countWhere('Ticket', A)).toBe(1);
      });
      await inContext(null, async () => {
        expect(await countWhere('Ticket', A)).toBe(0);
        const { rows } = await client.query<{ org: string | null }>(
          `SELECT current_setting('app.org_id', true) AS org`,
        );
        expect(rows[0]!.org ?? '').toBe('');
      });
    });
  });

  describe('removal', () => {
    it('removeShadowRls takes every policy and helper away; applying restores them', async () => {
      await removeShadowRls();
      const state = async () =>
        (
          await owner.query<{ policies: string; secured: string; helpers: string }>(
            `SELECT (SELECT count(*) FROM pg_catalog.pg_policies WHERE schemaname = 'public') AS policies,
                    (SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                      WHERE n.nspname = 'public' AND c.relrowsecurity) AS secured,
                    (SELECT count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
                      WHERE n.nspname = 'public' AND p.proname LIKE 'pulsedesk\\_%') AS helpers`,
          )
        ).rows[0]!;
      expect(await state()).toEqual({ policies: '0', secured: '0', helpers: '0' });
      // Without policies, the runtime role sees A's rows with no context (today's behaviour).
      await inContext(null, async () => {
        expect(await countWhere('Ticket', A)).toBe(1);
      });
      await removeShadowRls(); // idempotent
      await applyShadowRls(runtime!.role);
      expect(await state()).toEqual({ policies: '19', secured: '15', helpers: '2' });
      await inContext(null, async () => {
        expect(await countWhere('Ticket', A)).toBe(0);
      });
    });
  });
});
