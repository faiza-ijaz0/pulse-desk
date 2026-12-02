import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../src/client.ts';
import { loadWorkspaceEnv } from '../src/env.ts';
import { SEED_ORGANIZATIONS, SEED_USERS } from '../src/seed/data.ts';
import { seedDatabase } from '../src/seed/seed.ts';
import { createTestClient } from './helpers.ts';

loadWorkspaceEnv();

let db: Database;

beforeAll(() => {
  db = createTestClient();
});

afterAll(async () => {
  await db.$disconnect();
});

describe('development seed', () => {
  it('is repeatable: running it twice converges on the same data', async () => {
    const first = await seedDatabase(db, { passwordHash: 'not-a-real-hash' });
    const second = await seedDatabase(db, { passwordHash: 'not-a-real-hash' });

    expect(second).toEqual(first);
    expect(first.organizations).toBe(2);

    const orgs = await db.organization.findMany({
      where: { slug: { in: SEED_ORGANIZATIONS.map((o) => o.slug) } },
    });
    expect(orgs).toHaveLength(2);
    expect(await db.user.count({ where: { email: { in: SEED_USERS.map((u) => u.email) } } })).toBe(
      SEED_USERS.length,
    );
  });

  it('keeps each organization’s tickets inside that organization', async () => {
    await seedDatabase(db, { passwordHash: 'not-a-real-hash' });

    for (const seedOrg of SEED_ORGANIZATIONS) {
      const org = await db.organization.findUniqueOrThrow({ where: { slug: seedOrg.slug } });
      const tickets = await db.ticket.findMany({
        where: { organizationId: org.id },
        include: { customer: true, messages: true },
      });

      expect(tickets).toHaveLength(seedOrg.tickets.length);
      expect(org.ticketSequence).toBe(seedOrg.tickets.length);
      for (const ticket of tickets) {
        expect(ticket.customer.organizationId).toBe(org.id);
        expect(ticket.messages.every((m) => m.organizationId === org.id)).toBe(true);
      }
    }
  });

  it('gives the multi-org user a different role in each organization', async () => {
    await seedDatabase(db, { passwordHash: 'not-a-real-hash' });
    const riley = await db.user.findUniqueOrThrow({
      where: { email: 'riley@pulsedesk.test' },
      include: { memberships: { include: { organization: true } } },
    });

    const roles = Object.fromEntries(riley.memberships.map((m) => [m.organization.slug, m.role]));
    expect(roles).toEqual({ brightwave: 'AGENT', kestrel: 'ADMIN' });
  });
});

// M9: the seed follows the SLA pause gate and never changes it. A freshly migrated test
// database starts DORMANT. The gate is set directly here only with no seeded tickets present,
// so its invariants hold throughout; the file leaves it DORMANT, as it found it.
describe('development seed and the SLA pause gate', () => {
  const slugs = SEED_ORGANIZATIONS.map((o) => o.slug);

  async function setGate(state: 'DORMANT' | 'ACTIVE') {
    await db.organization.deleteMany({ where: { slug: { in: slugs } } });
    await db.$executeRaw`UPDATE "SlaPauseGate" SET "state" = ${state}::"SlaPauseGateState" WHERE "id" = 1`;
  }

  async function gateState() {
    const rows = await db.$queryRaw<{ state: string }[]>`
      SELECT "state"::text AS "state" FROM "SlaPauseGate" WHERE "id" = 1`;
    return rows[0]?.state;
  }

  async function seededTickets() {
    const orgs = await db.organization.findMany({ where: { slug: { in: slugs } } });
    const tickets = [];
    for (const org of orgs) {
      tickets.push(
        ...(await db.ticket.findMany({
          where: { organizationId: org.id },
          select: { status: true, slaPausedAt: true },
        })),
      );
    }
    return tickets;
  }

  afterAll(async () => {
    await setGate('DORMANT');
  });

  it('DORMANT: seeds no pause start, and leaves the gate DORMANT', async () => {
    await setGate('DORMANT');
    await seedDatabase(db, { passwordHash: 'not-a-real-hash' });

    const tickets = await seededTickets();
    expect(tickets.some((t) => t.status === 'PENDING')).toBe(true);
    expect(tickets.every((t) => t.slaPausedAt === null)).toBe(true);
    expect(await gateState()).toBe('DORMANT');
  });

  it('ACTIVE: every seeded PENDING ticket carries a pause start, and the gate stays ACTIVE', async () => {
    await setGate('ACTIVE');
    await seedDatabase(db, { passwordHash: 'not-a-real-hash' });

    const tickets = await seededTickets();
    for (const t of tickets) {
      expect(t.slaPausedAt !== null).toBe(t.status === 'PENDING');
    }
    expect(await gateState()).toBe('ACTIVE');
  });
});
