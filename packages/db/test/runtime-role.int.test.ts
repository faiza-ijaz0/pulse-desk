import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertSafeTestDatabase } from '../src/test-database-target.ts';
import { applyShadowRls, removeShadowRls } from '../src/testing.ts';
import { TENANT_TABLES, runtimeConnection, sqlState } from './rls-harness.ts';

/**
 * The restricted runtime role (Phase 3, M1) on the real, migrated schema: it is what the API
 * will connect as once RLS is on, so it must be able to read and write application data and
 * nothing more. Skipped only when TEST_RUNTIME_DATABASE_URL is unset locally.
 */
const runtime = runtimeConnection();
const INSUFFICIENT_PRIVILEGE = '42501';

let client: pg.Client;

describe.skipIf(!runtime)('the runtime role', () => {
  beforeAll(async () => {
    client = new pg.Client({ connectionString: runtime!.url });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
  });

  it('is a plain login role: no superuser, BYPASSRLS, role or database creation, or replication', async () => {
    const { rows } = await client.query<Record<string, unknown>>(
      `SELECT current_user AS "user", r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
              r.rolreplication, r.rolinherit,
              (SELECT count(*)::int FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid) AS memberships
         FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`,
    );
    expect(rows[0]).toEqual({
      user: runtime!.role,
      rolsuper: false,
      rolbypassrls: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
      rolinherit: false,
      memberships: 0,
    });
  });

  it('owns nothing in the database', async () => {
    const { rows } = await client.query<{ owned: number }>(
      `SELECT (SELECT count(*) FROM pg_catalog.pg_class WHERE relowner = r.oid)
            + (SELECT count(*) FROM pg_catalog.pg_namespace WHERE nspowner = r.oid)
            + (SELECT count(*) FROM pg_catalog.pg_proc WHERE proowner = r.oid) AS owned
         FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`,
    );
    expect(Number(rows[0]?.owned)).toBe(0);
  });

  it('can read and write every tenant table (the grants the API needs)', async () => {
    for (const table of Object.keys(TENANT_TABLES)) {
      const privileges = await client.query<Record<string, boolean>>(
        `SELECT has_table_privilege(current_user, $1, 'SELECT') AS s,
                has_table_privilege(current_user, $1, 'INSERT') AS i,
                has_table_privilege(current_user, $1, 'UPDATE') AS u,
                has_table_privilege(current_user, $1, 'DELETE') AS d,
                has_table_privilege(current_user, $1, 'TRUNCATE') AS t,
                has_table_privilege(current_user, $1, 'REFERENCES') AS r,
                has_table_privilege(current_user, $1, 'TRIGGER') AS g`,
        [`public."${table}"`],
      );
      expect({ table, ...privileges.rows[0] }).toEqual({
        table,
        s: true,
        i: true,
        u: true,
        d: true,
        t: false,
        r: false,
        g: false,
      });
      await client.query(`SELECT count(*) FROM public."${table}"`);
    }
  });

  it.each([
    ['create a table', 'CREATE TABLE public."RuntimeProbe" (id int)'],
    ['create a schema', 'CREATE SCHEMA runtime_probe'],
    ['alter a table', 'ALTER TABLE public."Ticket" ADD COLUMN "probe" int'],
    ['create an index', 'CREATE INDEX "Ticket_probe_idx" ON public."Ticket" ("createdAt")'],
    ['drop a table', 'DROP TABLE public."Ticket"'],
    ['truncate a table', 'TRUNCATE public."Ticket"'],
    ['disable triggers', 'ALTER TABLE public."AuditLog" DISABLE TRIGGER ALL'],
    ['enable or disable RLS', 'ALTER TABLE public."Ticket" ENABLE ROW LEVEL SECURITY'],
    ['read the migration history', 'SELECT count(*) FROM public."_prisma_migrations"'],
    ['create a role', 'CREATE ROLE runtime_probe'],
    ['create a database', 'CREATE DATABASE runtime_probe'],
    ['grant itself BYPASSRLS', 'ALTER ROLE CURRENT_USER BYPASSRLS'],
    ['skip triggers and FK checks', 'SET session_replication_role = replica'],
  ])('may not %s', async (_label, sql) => {
    expect(await sqlState(client.query(sql))).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('may not become the owner', async () => {
    const owner = new URL(assertSafeTestDatabase(process.env).url).username;
    expect(await sqlState(client.query(`SET ROLE ${client.escapeIdentifier(owner)}`))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
  });

  it('sees every Phase 3 tenant table with its uuid tenant key (the M3 contract)', async () => {
    const { rows } = await client.query<{ table: string; column: string; type: string }>(
      `SELECT table_name AS "table", column_name AS "column", data_type AS "type"
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ANY($1::text[])
          AND column_name = ANY($2::text[]) AND is_nullable = 'NO'`,
      [Object.keys(TENANT_TABLES), ['id', 'organizationId']],
    );
    for (const [table, column] of Object.entries(TENANT_TABLES)) {
      expect(rows).toContainEqual({ table, column, type: 'uuid' });
    }
  });

  // Phase 3, M2.6 Stage A: the shadow policies (prisma/rls/policies.sql) on the real tables.
  // rls-policies.int.test.ts has the full matrix; these two pin the contract per table.
  describe('with the shadow RLS policies applied', () => {
    const foreign = randomUUID();
    const user = randomUUID();

    beforeAll(async () => {
      const owner = new pg.Client({ connectionString: assertSafeTestDatabase(process.env).url });
      await owner.connect();
      try {
        // One organization with a row in every tenant table (the owner bypasses RLS). The IDs
        // are generated here, so the literals below are safe.
        const [team, customer, policy, ticket, tag] = [1, 2, 3, 4, 5].map(() => randomUUID());
        await owner.query(`
          INSERT INTO "User" ("id", "email", "passwordHash", "name", "updatedAt")
            VALUES ('${user}', 'runtime-${user}@example.test', 'not-a-hash', 'Runtime', now());
          INSERT INTO "Organization" ("id", "name", "slug", "updatedAt")
            VALUES ('${foreign}', 'Foreign', 'runtime-${foreign}', now());
          INSERT INTO "Membership" ("id", "organizationId", "userId", "role")
            VALUES ('${randomUUID()}', '${foreign}', '${user}', 'OWNER');
          INSERT INTO "Invitation" ("id", "organizationId", "email", "role", "tokenHash", "expiresAt")
            VALUES ('${randomUUID()}', '${foreign}', 'runtime-invitee-${foreign}@example.test', 'AGENT',
                    '${randomUUID()}', now() + interval '1 day');
          INSERT INTO "Team" ("id", "organizationId", "name", "updatedAt") VALUES ('${team}', '${foreign}', 'T', now());
          INSERT INTO "TeamMember" ("organizationId", "teamId", "userId") VALUES ('${foreign}', '${team}', '${user}');
          INSERT INTO "Customer" ("id", "organizationId", "email", "updatedAt")
            VALUES ('${customer}', '${foreign}', 'runtime-customer-${foreign}@example.test', now());
          INSERT INTO "SlaPolicy" ("id", "organizationId", "name", "updatedAt") VALUES ('${policy}', '${foreign}', 'P', now());
          INSERT INTO "SlaTarget" ("id", "organizationId", "slaPolicyId", "priority", "firstResponseMinutes", "resolutionMinutes")
            VALUES ('${randomUUID()}', '${foreign}', '${policy}', 'NORMAL', 60, 480);
          INSERT INTO "Ticket" ("id", "organizationId", "number", "subject", "customerId", "updatedAt")
            VALUES ('${ticket}', '${foreign}', 1, 'Foreign', '${customer}', now());
          INSERT INTO "Message" ("id", "organizationId", "ticketId", "authorType", "body")
            VALUES ('${randomUUID()}', '${foreign}', '${ticket}', 'SYSTEM', 'Foreign');
          INSERT INTO "Tag" ("id", "organizationId", "name") VALUES ('${tag}', '${foreign}', 'tag');
          INSERT INTO "TicketTag" ("organizationId", "ticketId", "tagId") VALUES ('${foreign}', '${ticket}', '${tag}');
          INSERT INTO "TicketEvent" ("id", "organizationId", "ticketId", "actorType", "type")
            VALUES ('${randomUUID()}', '${foreign}', '${ticket}', 'SYSTEM', 'CREATED');
          INSERT INTO "AuditLog" ("id", "organizationId", "action") VALUES ('${randomUUID()}', '${foreign}', 'runtime.fixture');
          INSERT INTO "OrganizationDeletion" ("id", "organizationId", "slug", "deletedByUserId", "memberCount", "ticketCount", "customerCount")
            VALUES ('${randomUUID()}', '${foreign}', 'runtime-${foreign}', '${user}', 0, 0, 0);
        `);
      } finally {
        await owner.end();
      }
      await applyShadowRls(runtime!.role);
    });

    afterAll(async () => {
      await removeShadowRls();
      const owner = new pg.Client({ connectionString: assertSafeTestDatabase(process.env).url });
      await owner.connect();
      try {
        // The organization cascades; its OrganizationDeletion row is append-only and stays.
        await owner.query(`DELETE FROM "Organization" WHERE "id" = $1`, [foreign]);
        await owner.query(`DELETE FROM "User" WHERE "id" = $1`, [user]);
      } finally {
        await owner.end();
      }
    });

    it('every TENANT_TABLES entry has RLS enabled (not forced) with a policy on its tenant key', async () => {
      for (const [table, column] of Object.entries(TENANT_TABLES)) {
        const { rows } = await client.query<{ enabled: boolean; forced: boolean; keyed: number }>(
          `SELECT c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                  (SELECT count(*)::int FROM pg_catalog.pg_policies p
                    WHERE p.schemaname = 'public' AND p.tablename = c.relname
                      AND coalesce(p.qual, p.with_check) LIKE $2) AS keyed
             FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relname = $1`,
          [table, `%${column === 'id' ? 'id' : `"${column}"`} = pulsedesk_current_org_id()%`],
        );
        expect({ table, ...rows[0] }).toEqual({
          table,
          enabled: true,
          forced: false,
          keyed: expect.any(Number) as unknown,
        });
        expect({ table, keyed: rows[0]!.keyed > 0 }).toEqual({ table, keyed: true });
      }
    });

    it('cross-tenant SELECT/INSERT/UPDATE/DELETE fail on each real table, per rls-isolation', async () => {
      const acting = randomUUID(); // another organization's context
      for (const [table, column] of Object.entries(TENANT_TABLES)) {
        const key = `"${column}"`;
        const outcome = async <T>(work: () => Promise<T>): Promise<T> => {
          await client.query('BEGIN');
          try {
            await client.query(`SELECT set_config('app.org_id', $1, true)`, [acting]);
            return await work();
          } finally {
            await client.query('ROLLBACK');
          }
        };
        const visible = await outcome(
          async () =>
            (await client.query(`SELECT 1 FROM "${table}" WHERE ${key} = $1`, [foreign])).rowCount,
        );
        const updated = await outcome(
          async () =>
            (
              await client.query(`UPDATE "${table}" SET ${key} = ${key} WHERE ${key} = $1`, [
                foreign,
              ])
            ).rowCount,
        );
        const deleted = await outcome(
          async () =>
            (await client.query(`DELETE FROM "${table}" WHERE ${key} = $1`, [foreign])).rowCount,
        );
        // The foreign organization's own values, written from another context: refused by
        // WITH CHECK before any constraint or unique index is consulted.
        const inserted = await outcome(() =>
          sqlState(
            client.query(
              `INSERT INTO "${table}" SELECT (jsonb_populate_record(NULL::"${table}", jsonb_build_object($2::text, $1::uuid))).*`,
              [foreign, column],
            ),
          ),
        );
        expect({ table, visible, updated, deleted, inserted }).toEqual({
          table,
          visible: 0,
          updated: 0,
          deleted: 0,
          inserted: INSUFFICIENT_PRIVILEGE,
        });
      }
    });
  });
});
