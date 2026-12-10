import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.ts';
import {
  HARNESS_SCHEMA,
  TENANT_SETTING,
  asOwner,
  createHarness,
  dropHarness,
  inTenant,
  runtimeConnection,
  sqlState,
  visibleOrgs,
  type HarnessTenants,
} from './rls-harness.ts';

/**
 * Tenant isolation as PostgreSQL enforces it for the restricted runtime role (Phase 3, M1),
 * on the fixture schema from rls-harness.ts. Skipped only when TEST_RUNTIME_DATABASE_URL is
 * unset locally; in CI the global setup refuses to run without it.
 */
const runtime = runtimeConnection();
const NOTE = `${HARNESS_SCHEMA}.note`;
const INSUFFICIENT_PRIVILEGE = '42501'; // also "new row violates row-level security policy"

let tenants: HarnessTenants;
const pools: pg.Pool[] = [];

function runtimePool(max: number): pg.Pool {
  const pool = new pg.Pool({ connectionString: runtime?.url, max });
  pools.push(pool);
  return pool;
}

/** One dedicated session as the runtime role. */
async function session(): Promise<pg.PoolClient> {
  return runtimePool(1).connect();
}

describe.skipIf(!runtime)('row-level security for the runtime role', () => {
  beforeAll(async () => {
    tenants = await createHarness(runtime!.role);
  });

  afterAll(async () => {
    await Promise.all(pools.map((pool) => pool.end()));
    await dropHarness();
  });

  describe('cross-tenant isolation (acting in organization A)', () => {
    it('SELECT returns only A’s rows, and B’s rows are not found by ID', async () => {
      const client = await session();
      try {
        await inTenant(client, tenants.orgA, async () => {
          expect(await visibleOrgs(client)).toEqual([tenants.orgA]);
          const { rows } = await client.query(`SELECT "id" FROM ${NOTE} WHERE "id" = $1`, [
            tenants.rowsB[0],
          ]);
          expect(rows).toEqual([]);
        });
      } finally {
        client.release();
      }
    });

    it('INSERT is allowed for A and refused for B', async () => {
      const client = await session();
      try {
        const own = randomUUID();
        await inTenant(client, tenants.orgA, () =>
          client.query(`INSERT INTO ${NOTE} VALUES ($1, $2, 'mine')`, [own, tenants.orgA]),
        );
        const foreign = randomUUID();
        const state = await sqlState(
          inTenant(client, tenants.orgA, () =>
            client.query(`INSERT INTO ${NOTE} VALUES ($1, $2, 'theirs')`, [foreign, tenants.orgB]),
          ),
        );
        expect(state).toBe(INSUFFICIENT_PRIVILEGE);
        expect(await asOwner(`SELECT 1 FROM ${NOTE} WHERE "id" = $1`, [foreign])).toEqual([]);
        await asOwner(`DELETE FROM ${NOTE} WHERE "id" = $1`, [own]);
      } finally {
        client.release();
      }
    });

    it('UPDATE reaches none of B’s rows, and cannot move A’s rows into B', async () => {
      const client = await session();
      try {
        const updated = await inTenant(client, tenants.orgA, () =>
          client.query(`UPDATE ${NOTE} SET "body" = 'hijacked' WHERE "id" = $1`, [
            tenants.rowsB[0],
          ]),
        );
        expect(updated.rowCount).toBe(0);
        const moved = await sqlState(
          inTenant(client, tenants.orgA, () =>
            client.query(`UPDATE ${NOTE} SET "organizationId" = $1 WHERE "id" = $2`, [
              tenants.orgB,
              tenants.rowsA[0],
            ]),
          ),
        );
        expect(moved).toBe(INSUFFICIENT_PRIVILEGE);
        const stored = await asOwner<{ id: string; organizationId: string; body: string }>(
          `SELECT "id", "organizationId", "body" FROM ${NOTE} WHERE "id" = ANY($1::uuid[]) ORDER BY "id"`,
          [[tenants.rowsA[0], tenants.rowsB[0]]],
        );
        expect(stored).toEqual(
          expect.arrayContaining([
            { id: tenants.rowsA[0], organizationId: tenants.orgA, body: 'seed' },
            { id: tenants.rowsB[0], organizationId: tenants.orgB, body: 'seed' },
          ]),
        );
      } finally {
        client.release();
      }
    });

    it('DELETE reaches none of B’s rows', async () => {
      const client = await session();
      try {
        const deleted = await inTenant(client, tenants.orgA, () =>
          client.query(`DELETE FROM ${NOTE} WHERE "organizationId" = $1`, [tenants.orgB]),
        );
        expect(deleted.rowCount).toBe(0);
        expect(
          await asOwner(`SELECT "id" FROM ${NOTE} WHERE "organizationId" = $1`, [tenants.orgB]),
        ).toHaveLength(tenants.rowsB.length);
      } finally {
        client.release();
      }
    });

    it('the owner bypasses the policy (why the API must not connect as the owner)', async () => {
      const rows = await asOwner<{ organizationId: string }>(
        `SELECT DISTINCT "organizationId" FROM ${NOTE}`,
      );
      expect(rows.map((row) => row.organizationId).sort()).toEqual(
        [tenants.orgA, tenants.orgB].sort(),
      );
    });

    it('the runtime role cannot switch the policy off', async () => {
      const client = await session();
      try {
        expect(await sqlState(client.query(`ALTER TABLE ${NOTE} DISABLE ROW LEVEL SECURITY`))).toBe(
          INSUFFICIENT_PRIVILEGE,
        );
        expect(await sqlState(client.query(`DROP POLICY note_tenant ON ${NOTE}`))).toBe(
          INSUFFICIENT_PRIVILEGE,
        );
      } finally {
        client.release();
      }
    });
  });

  describe('missing and empty tenant context (fails closed)', () => {
    it('no context: reads nothing and may write nothing', async () => {
      const client = await session();
      try {
        await inTenant(client, null, async () => {
          expect(await visibleOrgs(client)).toEqual([]);
        });
        expect(
          await sqlState(
            inTenant(client, null, () =>
              client.query(`INSERT INTO ${NOTE} VALUES ($1, $2, 'x')`, [
                randomUUID(),
                tenants.orgA,
              ]),
            ),
          ),
        ).toBe(INSUFFICIENT_PRIVILEGE);
      } finally {
        client.release();
      }
    });

    it('an empty context reads nothing, without an error', async () => {
      const client = await session();
      try {
        await inTenant(client, '', async () => {
          expect(await visibleOrgs(client)).toEqual([]);
        });
      } finally {
        client.release();
      }
    });

    it('a malformed context is an error, never a match', async () => {
      const client = await session();
      try {
        expect(await sqlState(inTenant(client, 'not-a-uuid', () => visibleOrgs(client)))).toBe(
          '22P02',
        );
      } finally {
        client.release();
      }
    });

    it('after a tenant transaction ends, the same session reads the setting as empty and sees nothing', async () => {
      const client = await session();
      try {
        await inTenant(client, tenants.orgA, () => visibleOrgs(client));
        const { rows } = await client.query<{ value: string | null }>(
          `SELECT current_setting('${TENANT_SETTING}', true) AS value`,
        );
        // Empty, not NULL: why the policy needs NULLIF before the uuid cast.
        expect(rows[0]?.value).toBe('');
        expect(await visibleOrgs(client)).toEqual([]);
      } finally {
        client.release();
      }
    });
  });

  describe('transaction-local tenant context', () => {
    it('lives exactly as long as its transaction, whether it commits or rolls back', async () => {
      const client = await session();
      const setting = async () =>
        (
          await client.query<{ value: string | null }>(
            `SELECT current_setting('${TENANT_SETTING}', true) AS value`,
          )
        ).rows[0]?.value ?? null;
      try {
        await inTenant(client, tenants.orgA, async () => {
          expect(await setting()).toBe(tenants.orgA);
        });
        expect(await setting()).toBe('');

        await client.query('BEGIN');
        await client.query(`SELECT set_config('${TENANT_SETTING}', $1, true)`, [tenants.orgB]);
        expect(await visibleOrgs(client)).toEqual([tenants.orgB]);
        await client.query('ROLLBACK');
        expect(await setting()).toBe('');
        expect(await visibleOrgs(client)).toEqual([]);
      } finally {
        client.release();
      }
    });

    it('a session-level setting would outlive its transaction (why only is_local = true is allowed)', async () => {
      const client = await session();
      try {
        await client.query(`SELECT set_config('${TENANT_SETTING}', $1, false)`, [tenants.orgA]);
        await client.query('BEGIN');
        await client.query('COMMIT');
        expect(await visibleOrgs(client)).toEqual([tenants.orgA]); // leaked into the next use
      } finally {
        await client.query(`RESET ${TENANT_SETTING}`);
        client.release();
      }
    });
  });

  describe('a pool of one connection never carries a tenant to the next user', () => {
    it('pg: alternating tenants on the same backend each see only their own rows', async () => {
      const pool = runtimePool(1);
      const backends = new Set<number>();
      for (let i = 0; i < 6; i++) {
        const organizationId = i % 2 === 0 ? tenants.orgA : tenants.orgB;
        const client = await pool.connect();
        try {
          const seen = await inTenant(client, organizationId, async () => {
            const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
            backends.add(rows[0]!.pid);
            return visibleOrgs(client);
          });
          expect(seen).toEqual([organizationId]);
        } finally {
          client.release();
        }
      }
      expect(backends.size).toBe(1); // really one reused connection
      const client = await pool.connect();
      try {
        expect(await visibleOrgs(client)).toEqual([]);
      } finally {
        client.release();
      }
    });

    it('Prisma (adapter-pg, max 1): interactive transactions never see the previous tenant', async () => {
      const prisma = new PrismaClient({
        adapter: new PrismaPg({ connectionString: runtime!.url, max: 1 }),
      });
      try {
        const orgsIn = async (organizationId: string) =>
          prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(
              `SELECT set_config('${TENANT_SETTING}', $1, true)`,
              organizationId,
            );
            const rows = await tx.$queryRawUnsafe<{ organizationId: string }[]>(
              `SELECT DISTINCT "organizationId"::text AS "organizationId" FROM ${NOTE}`,
            );
            return rows.map((row) => row.organizationId);
          });
        for (let i = 0; i < 6; i++) {
          const organizationId = i % 2 === 0 ? tenants.orgA : tenants.orgB;
          expect(await orgsIn(organizationId)).toEqual([organizationId]);
        }
        const outside = await prisma.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM ${NOTE}`);
        expect(outside).toEqual([]);
      } finally {
        await prisma.$disconnect();
      }
    });
  });

  describe('concurrent work for different organizations', () => {
    it('pg: 24 overlapping transactions on 4 connections each see only their own tenant', async () => {
      const pool = runtimePool(4);
      const results = await Promise.all(
        Array.from({ length: 24 }, async (_, i) => {
          const organizationId = i % 2 === 0 ? tenants.orgA : tenants.orgB;
          const client = await pool.connect();
          try {
            const seen = await inTenant(client, organizationId, async () => {
              await client.query('SELECT pg_sleep($1::float8)', [(i % 5) / 100]);
              return visibleOrgs(client);
            });
            return { organizationId, seen };
          } finally {
            client.release();
          }
        }),
      );
      for (const { organizationId, seen } of results) expect(seen).toEqual([organizationId]);
    });

    it('Prisma: concurrent interactive transactions each see only their own tenant', async () => {
      const prisma = new PrismaClient({
        adapter: new PrismaPg({ connectionString: runtime!.url, max: 4 }),
      });
      try {
        const results = await Promise.all(
          Array.from({ length: 16 }, (_, i) => {
            const organizationId = i % 2 === 0 ? tenants.orgA : tenants.orgB;
            return prisma.$transaction(async (tx) => {
              await tx.$executeRawUnsafe(
                `SELECT set_config('${TENANT_SETTING}', $1, true)`,
                organizationId,
              );
              await tx.$executeRawUnsafe('SELECT pg_sleep($1::float8)', (i % 4) / 100);
              const rows = await tx.$queryRawUnsafe<{ organizationId: string }[]>(
                `SELECT DISTINCT "organizationId"::text AS "organizationId" FROM ${NOTE}`,
              );
              return { organizationId, seen: rows.map((row) => row.organizationId) };
            });
          }),
        );
        for (const { organizationId, seen } of results) expect(seen).toEqual([organizationId]);
      } finally {
        await prisma.$disconnect();
      }
    });
  });

  describe('cross-tenant system work through a SECURITY DEFINER function', () => {
    it('is refused until granted, then returns IDs for every tenant while direct reads stay empty', async () => {
      const client = await session();
      try {
        expect(await sqlState(client.query(`SELECT * FROM ${HARNESS_SCHEMA}.all_note_ids()`))).toBe(
          INSUFFICIENT_PRIVILEGE,
        );
        await asOwner(
          `GRANT EXECUTE ON FUNCTION ${HARNESS_SCHEMA}.all_note_ids() TO ${runtime!.role}`,
        );
        const { rows } = await client.query<{ organizationId: string }>(
          `SELECT DISTINCT "organizationId" FROM ${HARNESS_SCHEMA}.all_note_ids()`,
        );
        expect(rows.map((row) => row.organizationId).sort()).toEqual(
          [tenants.orgA, tenants.orgB].sort(),
        );
        expect(await visibleOrgs(client)).toEqual([]);
        const config = await asOwner<{ config: string[] | null }>(
          `SELECT p.proconfig AS config FROM pg_catalog.pg_proc p
             JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = $1 AND p.proname = 'all_note_ids'`,
          [HARNESS_SCHEMA],
        );
        expect(config[0]?.config).toEqual(['search_path=pg_catalog, pg_temp']);
      } finally {
        client.release();
      }
    });
  });
});
