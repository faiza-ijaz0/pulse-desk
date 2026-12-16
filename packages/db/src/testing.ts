import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import pg from 'pg';
import { loadWorkspaceEnv } from './env.ts';
import {
  RUNTIME_DATABASE_URL_VARIABLE,
  assertSafeTestDatabase,
  describeTarget,
  runtimeTestDatabase,
  type RuntimeTestDatabase,
} from './test-database-target.ts';

export {
  RUNTIME_DATABASE_URL_VARIABLE,
  TEST_DATABASE_NAME,
  UnsafeTestDatabaseError,
  assertSafeTestDatabase,
  describeTarget,
  runtimeTestDatabase,
  type RuntimeTestDatabase,
} from './test-database-target.ts';

/**
 * Resets the integration-test database and applies every migration from scratch, so suites
 * exercise the committed migration SQL (not `db push`). Used as Vitest `globalSetup` by every
 * workspace with database integration tests. Before Prisma is started, the target must pass
 * `assertSafeTestDatabase` (a local database named `pulsedesk_test` that isn't the development
 * database); anything else fails loudly rather than skipping.
 */
export function resetTestDatabase(): string {
  // Shell variables win over .env; the check below sees the final values either way.
  loadWorkspaceEnv();
  const { url, target } = assertSafeTestDatabase(process.env);
  process.stdout.write(`Resetting the test database at ${describeTarget(target)}\n`);

  // Run Prisma's CLI entry point with this Node binary rather than through `pnpm exec`:
  // no shell is needed on Windows (where pnpm is a .cmd shim), so arguments are never
  // re-parsed by a shell. The schema and migrations are found through prisma.config.ts,
  // which lives in this package, so the CLI runs from here whichever workspace calls it.
  const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');
  execFileSync(process.execPath, [prismaCli, 'migrate', 'reset', '--force'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'inherit',
  });
  return url;
}

/** What the runtime role may do in the test database: data access only, never DDL. */
const RUNTIME_TABLE_PRIVILEGES = 'SELECT, INSERT, UPDATE, DELETE';

/**
 * Prepares the restricted runtime role (`TEST_RUNTIME_DATABASE_URL`) on the freshly reset test
 * database, so suites can connect as the role the API will use once RLS is enabled (Phase 3):
 * - creates it only when the owner may create roles (CI's container user; a disposable local
 *   cluster), and otherwise explains the one-time bootstrap without printing any password;
 * - refuses an existing role with any privileged attribute, any role membership, or ownership
 *   of anything in this database, so tests can never pass by accident as a privileged role;
 * - grants data access on the `public` tables (not `_prisma_migrations`). The reset recreates
 *   the tables, so this runs after every reset; it is idempotent.
 * Returns undefined when the variable is unset (then suites keep connecting as the owner),
 * except under CI, where a missing runtime role is an error.
 */
export async function prepareRuntimeRole(): Promise<RuntimeTestDatabase | undefined> {
  loadWorkspaceEnv();
  const runtime = runtimeTestDatabase(process.env);
  if (!runtime) {
    if (process.env.CI === 'true') {
      throw new Error(`${RUNTIME_DATABASE_URL_VARIABLE} must be set in CI.`);
    }
    process.stdout.write(
      `${RUNTIME_DATABASE_URL_VARIABLE} is not set: integration suites connect as the owner.\n`,
    );
    return undefined;
  }
  const { url: ownerUrl } = assertSafeTestDatabase(process.env);
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    const role = owner.escapeIdentifier(runtime.role);
    const existing = await owner.query<{
      privileged: boolean;
      memberships: number;
      owned: number;
    }>(
      `SELECT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication) AS privileged,
              (SELECT count(*)::int FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid) AS memberships,
              (SELECT count(*)::int FROM pg_catalog.pg_class c WHERE c.relowner = r.oid)
                + (SELECT count(*)::int FROM pg_catalog.pg_namespace n WHERE n.nspowner = r.oid)
                + (SELECT count(*)::int FROM pg_catalog.pg_proc p WHERE p.proowner = r.oid) AS owned
         FROM pg_catalog.pg_roles r WHERE r.rolname = $1`,
      [runtime.role],
    );
    const found = existing.rows[0];
    if (!found) {
      const canCreate = await owner.query<{ allowed: boolean }>(
        `SELECT (rolsuper OR rolcreaterole) AS allowed FROM pg_catalog.pg_roles WHERE rolname = current_user`,
      );
      if (!canCreate.rows[0]?.allowed) {
        throw new Error(
          `The runtime role "${runtime.role}" does not exist, and the owner of ${describeTarget(runtime.target)} ` +
            'may not create roles. Create it once as a superuser, with the password from ' +
            `${RUNTIME_DATABASE_URL_VARIABLE}:\n  CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB ` +
            "NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT PASSWORD '<password>';",
        );
      }
      const password = decodeURIComponent(new URL(runtime.url).password);
      await owner.query(
        `CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT PASSWORD ${owner.escapeLiteral(password)}`,
      );
    } else if (found.privileged || found.memberships > 0 || found.owned > 0) {
      throw new Error(
        `The runtime role "${runtime.role}" must be a plain login role: no SUPERUSER, BYPASSRLS, ` +
          'CREATEROLE, CREATEDB or REPLICATION, no role memberships, and owning nothing here.',
      );
    }

    const database = owner.escapeIdentifier(runtime.target.database);
    await owner.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
    await owner.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await owner.query(
      `GRANT ${RUNTIME_TABLE_PRIVILEGES} ON ALL TABLES IN SCHEMA public TO ${role}`,
    );
    await owner.query(`REVOKE ALL ON TABLE public."_prisma_migrations" FROM ${role}`);
  } finally {
    await owner.end();
  }

  // Prove the role logs in and is what the checks above required, from its own session.
  const self = new pg.Client({ connectionString: runtime.url });
  await self.connect();
  try {
    const me = await self.query<{ user: string; bypass: boolean; superuser: boolean }>(
      `SELECT current_user AS "user", rolbypassrls AS bypass, rolsuper AS superuser
         FROM pg_catalog.pg_roles WHERE rolname = current_user`,
    );
    const row = me.rows[0];
    if (row?.user !== runtime.role || row.bypass || row.superuser) {
      throw new Error(
        `Connected through ${RUNTIME_DATABASE_URL_VARIABLE} but not as a restricted role.`,
      );
    }
  } finally {
    await self.end();
  }
  process.stdout.write(
    `Runtime role "${runtime.role}" ready on ${describeTarget(runtime.target)} (no BYPASSRLS, not an owner).\n`,
  );
  return runtime;
}

/** The one source of the shadow RLS policies (Phase 3, M2.6; test databases only). */
export const SHADOW_RLS_SQL_FILE = new URL('../prisma/rls/policies.sql', import.meta.url);

/** The policy-helper functions policies.sql defines (and removeShadowRls drops). */
const SHADOW_RLS_FUNCTIONS = ['pulsedesk_current_org_id()', 'pulsedesk_current_user_id()'];

async function asTestDatabaseOwner<T>(work: (owner: pg.Client) => Promise<T>): Promise<T> {
  loadWorkspaceEnv();
  // Refuses anything but the local test database before connecting.
  const { url } = assertSafeTestDatabase(process.env);
  const owner = new pg.Client({ connectionString: url });
  await owner.connect();
  try {
    return await work(owner);
  } finally {
    await owner.end();
  }
}

/**
 * Applies the shadow RLS policies (prisma/rls/policies.sql) to the test database as its owner,
 * and lets `runtimeRole` call the policy helpers. Idempotent. The file runs as one simple-query
 * message, which PostgreSQL executes as a single implicit transaction: all of it, or none.
 * Test databases only (assertSafeTestDatabase); never a migration, never production.
 */
export async function applyShadowRls(runtimeRole: string): Promise<void> {
  const sql = readFileSync(SHADOW_RLS_SQL_FILE, 'utf8');
  await asTestDatabaseOwner(async (owner) => {
    await owner.query(sql);
    const role = owner.escapeIdentifier(runtimeRole);
    for (const fn of SHADOW_RLS_FUNCTIONS) {
      await owner.query(`GRANT EXECUTE ON FUNCTION ${fn} TO ${role}`);
    }
  });
}

/**
 * Removes the shadow RLS policies again: drops every `pulsedesk_*` policy in the public
 * schema, disables RLS on the tables that had it, and drops the helpers. Idempotent.
 */
export async function removeShadowRls(): Promise<void> {
  await asTestDatabaseOwner(async (owner) => {
    const policies = await owner.query<{ table: string; policy: string }>(
      `SELECT tablename AS "table", policyname AS "policy" FROM pg_catalog.pg_policies
        WHERE schemaname = 'public' AND policyname LIKE 'pulsedesk\\_%'`,
    );
    for (const { table, policy } of policies.rows) {
      await owner.query(
        `DROP POLICY IF EXISTS ${owner.escapeIdentifier(policy)} ON ${owner.escapeIdentifier(table)}`,
      );
    }
    const secured = await owner.query<{ table: string }>(
      `SELECT c.relname AS "table" FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity`,
    );
    for (const { table } of secured.rows) {
      await owner.query(`ALTER TABLE ${owner.escapeIdentifier(table)} DISABLE ROW LEVEL SECURITY`);
    }
    for (const fn of SHADOW_RLS_FUNCTIONS) {
      await owner.query(`DROP FUNCTION IF EXISTS ${fn}`);
    }
  });
}
