import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { assertSafeTestDatabase, runtimeTestDatabase } from '../src/test-database-target.ts';

/**
 * Database-level RLS test harness (Phase 3, M1). Until the M3 migration adds policies to the
 * real tables, the mechanics are proven on a disposable fixture schema that uses exactly the
 * policy shape Phase 3 will use:
 * - the tenant comes from the transaction-local setting `app.org_id`, read fail-closed
 *   (`NULLIF(current_setting('app.org_id', true), '')::uuid`: unset or empty matches nothing);
 * - one policy for every command, `USING` and `WITH CHECK` on "organizationId";
 * - a SECURITY DEFINER discovery function for cross-tenant system work, returning IDs only,
 *   with a pinned search_path.
 * The owner creates the schema (owner rights are needed for DDL); every test then connects as
 * the restricted runtime role, to which the policies apply.
 */
export const HARNESS_SCHEMA = 'rls_harness';
export const TENANT_SETTING = 'app.org_id';

/**
 * The tables Phase 3 puts under row-level security (M3), and the column each policy keys on.
 * Kept here so the M3 migration and its tests start from one checked list.
 */
export const TENANT_TABLES: Readonly<Record<string, string>> = {
  Organization: 'id',
  Membership: 'organizationId',
  Invitation: 'organizationId',
  Team: 'organizationId',
  TeamMember: 'organizationId',
  Customer: 'organizationId',
  SlaPolicy: 'organizationId',
  SlaTarget: 'organizationId',
  Ticket: 'organizationId',
  Message: 'organizationId',
  Tag: 'organizationId',
  TicketTag: 'organizationId',
  TicketEvent: 'organizationId',
  AuditLog: 'organizationId',
  OrganizationDeletion: 'organizationId',
};

/** The runtime role's connection, or undefined when TEST_RUNTIME_DATABASE_URL is unset. */
export function runtimeConnection() {
  return runtimeTestDatabase(process.env);
}

export function ownerConnectionString(): string {
  return assertSafeTestDatabase(process.env).url;
}

/** The two tenants the fixture rows belong to, and the row IDs of each. */
export type HarnessTenants = {
  orgA: string;
  orgB: string;
  rowsA: string[];
  rowsB: string[];
};

/** (Re)creates the fixture schema as the owner and grants the runtime role data access only. */
export async function createHarness(runtimeRole: string): Promise<HarnessTenants> {
  const owner = new pg.Client({ connectionString: ownerConnectionString() });
  await owner.connect();
  const role = owner.escapeIdentifier(runtimeRole);
  const tenants: HarnessTenants = {
    orgA: randomUUID(),
    orgB: randomUUID(),
    rowsA: [randomUUID(), randomUUID()],
    rowsB: [randomUUID()],
  };
  try {
    await owner.query(`DROP SCHEMA IF EXISTS ${HARNESS_SCHEMA} CASCADE`);
    await owner.query(`CREATE SCHEMA ${HARNESS_SCHEMA}`);
    await owner.query(`
      CREATE FUNCTION ${HARNESS_SCHEMA}.current_org() RETURNS uuid
        LANGUAGE sql STABLE
        AS $$ SELECT NULLIF(current_setting('${TENANT_SETTING}', true), '')::uuid $$`);
    await owner.query(`
      CREATE TABLE ${HARNESS_SCHEMA}.note (
        "id" uuid PRIMARY KEY,
        "organizationId" uuid NOT NULL,
        "body" text NOT NULL
      )`);
    await owner.query(`ALTER TABLE ${HARNESS_SCHEMA}.note ENABLE ROW LEVEL SECURITY`);
    await owner.query(`
      CREATE POLICY note_tenant ON ${HARNESS_SCHEMA}.note
        USING ("organizationId" = ${HARNESS_SCHEMA}.current_org())
        WITH CHECK ("organizationId" = ${HARNESS_SCHEMA}.current_org())`);
    // Cross-tenant discovery for system work: IDs only, search_path pinned, owner-defined.
    await owner.query(`
      CREATE FUNCTION ${HARNESS_SCHEMA}.all_note_ids()
        RETURNS TABLE ("organizationId" uuid, "id" uuid)
        LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        AS $$ SELECT n."organizationId", n."id" FROM ${HARNESS_SCHEMA}.note n ORDER BY 2 $$`);
    await owner.query(`REVOKE ALL ON FUNCTION ${HARNESS_SCHEMA}.all_note_ids() FROM PUBLIC`);
    for (const [organizationId, ids] of [
      [tenants.orgA, tenants.rowsA],
      [tenants.orgB, tenants.rowsB],
    ] as const) {
      for (const id of ids) {
        await owner.query(
          `INSERT INTO ${HARNESS_SCHEMA}.note ("id", "organizationId", "body") VALUES ($1, $2, 'seed')`,
          [id, organizationId],
        );
      }
    }
    await owner.query(`GRANT USAGE ON SCHEMA ${HARNESS_SCHEMA} TO ${role}`);
    await owner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${HARNESS_SCHEMA}.note TO ${role}`);
    await owner.query(`GRANT EXECUTE ON FUNCTION ${HARNESS_SCHEMA}.current_org() TO ${role}`);
  } finally {
    await owner.end();
  }
  return tenants;
}

export async function dropHarness(): Promise<void> {
  const owner = new pg.Client({ connectionString: ownerConnectionString() });
  await owner.connect();
  try {
    await owner.query(`DROP SCHEMA IF EXISTS ${HARNESS_SCHEMA} CASCADE`);
  } finally {
    await owner.end();
  }
}

/** Runs one query as the owner (who bypasses RLS here), for checking what really is stored. */
export async function asOwner<T extends pg.QueryResultRow>(
  sql: string,
  values: unknown[] = [],
): Promise<T[]> {
  const owner = new pg.Client({ connectionString: ownerConnectionString() });
  await owner.connect();
  try {
    return (await owner.query<T>(sql, values)).rows;
  } finally {
    await owner.end();
  }
}

type Queryable = Pick<pg.ClientBase, 'query'>;

/**
 * The reference pattern Phase 3 will put in the application (M2): one transaction, whose first
 * statement sets the tenant with `is_local = true`, so it ends with the transaction. `null`
 * runs without any tenant.
 */
export async function inTenant<T>(
  client: Queryable,
  organizationId: string | null,
  work: () => Promise<T>,
): Promise<T> {
  await client.query('BEGIN');
  try {
    if (organizationId !== null) {
      await client.query(`SELECT set_config('${TENANT_SETTING}', $1, true)`, [organizationId]);
    }
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/** The organizations of the fixture rows the current session can see. */
export async function visibleOrgs(client: Queryable): Promise<string[]> {
  const { rows } = await client.query<{ organizationId: string }>(
    `SELECT DISTINCT "organizationId" FROM ${HARNESS_SCHEMA}.note ORDER BY 1`,
  );
  return rows.map((row) => row.organizationId);
}

/** The SQLSTATE of a failed query, or 'none' when it succeeded. */
export async function sqlState(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'none';
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : 'unknown';
  }
}
