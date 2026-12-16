import { DEFAULT_SLA_POLICY_NAME, DEFAULT_SLA_TARGETS } from '@pulsedesk/shared';
import { runTransaction, type Database, type TransactionClient } from '../client.ts';
import { dbContext, runWithDbContext } from '../db-context.ts';
import type { TicketPriority } from '../generated/prisma/enums.ts';
import { SEED_ORGANIZATIONS, SEED_USERS, type SeedOrganization } from './data.ts';

const MINUTE = 60_000;

export type SeedSummary = {
  organizations: number;
  users: number;
  memberships: number;
  tickets: number;
};

/**
 * Idempotent development seed. It deletes only the organizations and users it owns
 * (matched by slug / email), then recreates them. Unrelated data is left untouched,
 * so running it repeatedly always converges on the same fixture set.
 */
export async function seedDatabase(
  db: Database,
  options: { passwordHash: string; now?: Date },
): Promise<SeedSummary> {
  const now = options.now ?? new Date();

  // One transaction across every seeded organization: the allowlisted system operation
  // `seed` (Phase 3, M2.5). Development only (run.ts refuses production); under RLS (M3) it
  // runs as the owner, as migrations do.
  return runWithDbContext(dbContext.system('seed'), () =>
    runTransaction(
      db,
      async (tx) => {
        // The SLA pause gate (M9) decides whether seeded PENDING tickets carry a pause start.
        // Lock order as for the gate's activation: the Ticket table first, then the gate row, so
        // the gate can't change between reading it here and committing the tickets below
        // (lockSlaPauseGate explains the lock mode).
        const pausing = (await lockSlaPauseGate(tx)) === 'ACTIVE';

        // Organization deletes cascade through every tenant-scoped table.
        await tx.organization.deleteMany({
          where: { slug: { in: SEED_ORGANIZATIONS.map((o) => o.slug) } },
        });
        await tx.user.deleteMany({ where: { email: { in: SEED_USERS.map((u) => u.email) } } });

        const userIds = new Map<string, string>();
        for (const user of SEED_USERS) {
          const created = await tx.user.create({
            data: {
              name: user.name,
              email: user.email,
              passwordHash: options.passwordHash,
              emailVerifiedAt: now,
            },
          });
          userIds.set(user.key, created.id);
        }

        let memberships = 0;
        let tickets = 0;
        for (const org of SEED_ORGANIZATIONS) {
          const result = await seedOrganization(tx, org, userIds, now, pausing);
          memberships += result.memberships;
          tickets += result.tickets;
        }

        return {
          organizations: SEED_ORGANIZATIONS.length,
          users: SEED_USERS.length,
          memberships,
          tickets,
        };
      },
      // READ COMMITTED, so the gate read after the table lock sees any activation committed
      // before the lock was granted (the database default, pinned rather than assumed).
      { timeout: 30_000, isolationLevel: 'ReadCommitted' },
    ),
  );
}

/** The gate contract this seed understands (SlaPauseGate_contract_version_check). */
const SLA_PAUSE_CONTRACT_VERSION = 1;

/**
 * Serializes the seed with the gate's activation and deactivation, then reads the gate. Throws,
 * rolling the whole seed back, if the gate is missing (migrations not applied) or speaks another
 * contract: the seed never guesses the gate's state and never changes it.
 *
 * Why ROW EXCLUSIVE on "Ticket", taken first (docs/architecture/data-model.md, "SLA pause gate"):
 * - It conflicts with the EXCLUSIVE lock that activation and deactivation take before touching
 *   the gate, so neither can change the gate while the seed runs, and the seed can't start its
 *   writes while either runs. With READ COMMITTED, the gate read below (a later statement) sees
 *   any change committed before this lock was granted; activation then sees the seeded tickets.
 * - It does not conflict with ROW SHARE (SELECT … FOR UPDATE) or ROW EXCLUSIVE (INSERT/UPDATE),
 *   which API ticket writes hold, so it never makes the seed and the API wait on each other at
 *   the table level. (EXCLUSIVE did: ticket creation locks the Organization row and then needs
 *   ROW EXCLUSIVE on "Ticket", while an EXCLUSIVE-holding seed would then need that same
 *   Organization row for its deletes — a deadlock.)
 * - The seed's own deletes and inserts take ROW EXCLUSIVE anyway, so it is never upgraded.
 */
async function lockSlaPauseGate(tx: TransactionClient): Promise<'DORMANT' | 'ACTIVE'> {
  await tx.$executeRaw`LOCK TABLE "Ticket" IN ROW EXCLUSIVE MODE`;
  const rows = await tx.$queryRaw<{ state: 'DORMANT' | 'ACTIVE'; contractVersion: number }[]>`
    SELECT "state"::text AS "state", "contractVersion"
    FROM "SlaPauseGate" WHERE "id" = 1 FOR SHARE`;
  const gate = rows[0];
  if (!gate) {
    throw new Error('The SLA pause gate is missing: apply the database migrations, then seed.');
  }
  if (gate.contractVersion !== SLA_PAUSE_CONTRACT_VERSION) {
    throw new Error(
      `The SLA pause gate speaks contract ${gate.contractVersion}; this seed understands ${SLA_PAUSE_CONTRACT_VERSION}.`,
    );
  }
  return gate.state;
}

function requireId(map: Map<string, string>, key: string, kind: string): string {
  const id = map.get(key);
  if (id === undefined) throw new Error(`Seed data references unknown ${kind} "${key}"`);
  return id;
}

async function seedOrganization(
  tx: TransactionClient,
  org: SeedOrganization,
  userIds: Map<string, string>,
  now: Date,
  pausing: boolean,
): Promise<{ memberships: number; tickets: number }> {
  const organization = await tx.organization.create({
    data: { slug: org.slug, name: org.name, ticketSequence: org.tickets.length },
  });
  const organizationId = organization.id;

  await tx.membership.createMany({
    data: org.members.map((m) => ({
      organizationId,
      userId: requireId(userIds, m.userKey, 'user'),
      role: m.role,
    })),
  });

  const teamIds = new Map<string, string>();
  for (const team of org.teams) {
    const created = await tx.team.create({ data: { organizationId, name: team.name } });
    teamIds.set(team.name, created.id);
    await tx.teamMember.createMany({
      data: team.memberKeys.map((key) => ({
        organizationId,
        teamId: created.id,
        userId: requireId(userIds, key, 'user'),
      })),
    });
  }

  const tagIds = new Map<string, string>();
  for (const tag of org.tags) {
    const created = await tx.tag.create({ data: { organizationId, ...tag } });
    tagIds.set(tag.name, created.id);
  }

  const customerIds = new Map<string, string>();
  for (const customer of org.customers) {
    const created = await tx.customer.create({ data: { organizationId, ...customer } });
    customerIds.set(customer.email, created.id);
  }

  // The same default policy every organization gets at sign-up (@pulsedesk/shared).
  const policy = await tx.slaPolicy.create({
    data: { organizationId, name: DEFAULT_SLA_POLICY_NAME, isDefault: true },
  });
  await tx.slaTarget.createMany({
    data: (Object.keys(DEFAULT_SLA_TARGETS) as TicketPriority[]).map((priority) => ({
      organizationId,
      slaPolicyId: policy.id,
      priority,
      ...DEFAULT_SLA_TARGETS[priority],
    })),
  });

  for (const [index, t] of org.tickets.entries()) {
    const openedAt = new Date(now.getTime() - t.openedMinutesAgo * MINUTE);
    const target = DEFAULT_SLA_TARGETS[t.priority];
    const firstRespondedAt =
      t.firstReplyAfterMinutes === undefined
        ? null
        : new Date(openedAt.getTime() + t.firstReplyAfterMinutes * MINUTE);
    const solvedAt = t.status === 'SOLVED' ? new Date(now.getTime() - 60 * MINUTE) : null;
    // A PENDING ticket's resolution SLA is paused (M8): it went to PENDING with the agent's
    // reply asking the customer for something, so the pause starts there. Only while the gate
    // is ACTIVE (M9): a DORMANT gate means no ticket carries a pause start, and activation
    // stamps PENDING tickets later.
    const slaPausedAt = pausing && t.status === 'PENDING' ? (firstRespondedAt ?? openedAt) : null;
    const customerId = requireId(customerIds, t.customerEmail, 'customer');
    const assigneeUserId = t.assigneeKey ? requireId(userIds, t.assigneeKey, 'user') : null;

    const ticket = await tx.ticket.create({
      data: {
        organizationId,
        number: index + 1,
        subject: t.subject,
        status: t.status,
        priority: t.priority,
        channel: t.channel,
        customerId,
        assigneeUserId,
        teamId: t.team ? requireId(teamIds, t.team, 'team') : null,
        slaPolicyId: policy.id,
        firstResponseDueAt: new Date(openedAt.getTime() + target.firstResponseMinutes * MINUTE),
        resolutionDueAt: new Date(openedAt.getTime() + target.resolutionMinutes * MINUTE),
        firstRespondedAt,
        solvedAt,
        slaPausedAt,
        createdAt: openedAt,
      },
    });

    await tx.message.create({
      data: {
        organizationId,
        ticketId: ticket.id,
        authorType: 'CUSTOMER',
        authorCustomerId: customerId,
        body: t.customerMessage,
        createdAt: openedAt,
      },
    });
    if (t.agentReply && firstRespondedAt && assigneeUserId) {
      await tx.message.create({
        data: {
          organizationId,
          ticketId: ticket.id,
          authorType: 'AGENT',
          authorUserId: assigneeUserId,
          body: t.agentReply,
          createdAt: firstRespondedAt,
        },
      });
    }
    if (t.internalNote && assigneeUserId) {
      await tx.message.create({
        data: {
          organizationId,
          ticketId: ticket.id,
          authorType: 'AGENT',
          authorUserId: assigneeUserId,
          visibility: 'INTERNAL',
          body: t.internalNote,
          createdAt: new Date((firstRespondedAt ?? openedAt).getTime() + MINUTE),
        },
      });
    }

    if (t.tags?.length) {
      await tx.ticketTag.createMany({
        data: t.tags.map((name) => ({
          organizationId,
          ticketId: ticket.id,
          tagId: requireId(tagIds, name, 'tag'),
        })),
      });
    }

    // No member opened these demo tickets: a USER event without a user would read as a
    // deleted account, so the seed records them as PulseDesk's (SYSTEM, no actorUserId).
    await tx.ticketEvent.create({
      data: {
        organizationId,
        ticketId: ticket.id,
        actorType: 'SYSTEM',
        type: 'CREATED',
        createdAt: openedAt,
      },
    });
  }

  return { memberships: org.members.length, tickets: org.tickets.length };
}
