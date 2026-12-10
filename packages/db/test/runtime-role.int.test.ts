import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertSafeTestDatabase } from '../src/test-database-target.ts';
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

  it.todo('M3: every TENANT_TABLES entry has RLS enabled with a policy on its tenant key');
  it.todo(
    'M3: cross-tenant SELECT/INSERT/UPDATE/DELETE fail on each real table, per rls-isolation',
  );
});
