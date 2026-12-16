import { runTransaction, type Database, type Prisma } from '@pulsedesk/db';
import { withTransactionRetry } from '../../lib/transactions.ts';

const organizationSelect = {
  id: true,
  name: true,
  slug: true,
  createdAt: true,
  autoCloseEnabled: true,
  autoCloseAfterMinutes: true,
} as const;

export type AuditEntry = {
  actorUserId: string;
  ipAddress: string | undefined;
  requestId: string;
};

/** The settings an organization's admins may change; undefined means "leave as is". */
export type OrganizationChanges = {
  name?: string | undefined;
  autoCloseEnabled?: boolean | undefined;
  autoCloseAfterMinutes?: number | undefined;
};

const CHANGEABLE = ['name', 'autoCloseEnabled', 'autoCloseAfterMinutes'] as const;

export function createOrganizationsRepository(db: Database) {
  return {
    findById(organizationId: string) {
      return db.organization.findUnique({
        where: { id: organizationId },
        select: organizationSelect,
      });
    },

    /**
     * Applies the given settings in one transaction with one audit entry listing exactly
     * what changed (`{ field: { from, to } }`). Values equal to the current ones change
     * nothing, so a no-op save writes and audits nothing. Null when the organization no
     * longer exists (deleted since the request's tenant check).
     */
    update(organizationId: string, changes: OrganizationChanges, audit: AuditEntry) {
      return runTransaction(db, async (tx) => {
        // Lock the row first, so concurrent updates apply in turn and each audit entry's
        // "from" is the value the previous update left. A deletion that holds the row makes
        // this wait; once it commits, no row comes back.
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT "id" FROM "Organization" WHERE "id" = ${organizationId}::uuid FOR UPDATE`;
        if (locked.length === 0) return null;
        const before = await tx.organization.findUniqueOrThrow({
          where: { id: organizationId },
          select: organizationSelect,
        });

        const data: Prisma.OrganizationUpdateInput = {};
        const metadata: Record<
          string,
          { from: string | number | boolean; to: string | number | boolean }
        > = {};
        for (const field of CHANGEABLE) {
          const next = changes[field];
          if (next === undefined || next === before[field]) continue;
          Object.assign(data, { [field]: next });
          metadata[field] = { from: before[field], to: next };
        }
        if (Object.keys(metadata).length === 0) return before;

        const organization = await tx.organization.update({
          where: { id: organizationId },
          data,
          select: organizationSelect,
        });
        await tx.auditLog.create({
          data: {
            organizationId,
            actorUserId: audit.actorUserId,
            action: 'organization.updated',
            targetType: 'Organization',
            targetId: organizationId,
            metadata,
            ipAddress: audit.ipAddress ?? null,
            requestId: audit.requestId,
          },
        });
        return organization;
      });
    },

    delete(input: DeleteOrganizationInput) {
      return deleteOrganization(db, input);
    },
  };
}

export type OrganizationsRepository = ReturnType<typeof createOrganizationsRepository>;

/** What a deletion found under its locks; only `deleted` changed anything. */
export type DeleteOutcome =
  | { kind: 'deleted'; slug: string; counts: DeletedCounts }
  | { kind: 'not_owner' }
  | { kind: 'name_mismatch' }
  | { kind: 'gone' };

export type DeletedCounts = { members: number; tickets: number; customers: number };

export type DeleteOrganizationInput = {
  organizationId: string;
  actorUserId: string;
  confirmationName: string;
  /** Recorded on the OrganizationDeletion tombstone. */
  requestId?: string;
};

/** A big organization's cascade can take a while; the default interactive limit is 5 s. */
const DELETE_TIMEOUT_MS = 60_000;

/**
 * Deletes an organization and, through the schema's cascades, every row it owns (members,
 * invitations, teams, customers, tickets with their messages, events and tags, SLA policies,
 * tags and audit entries). Users and other organizations are untouched. An append-only
 * OrganizationDeletion row, written in the same transaction, outlives it.
 *
 * Lock order (docs/architecture/data-model.md, "Concurrency"): first every row that some
 * writer locks *before* the organization row (memberships, teams, tags, customers, SLA
 * policies and targets, each table in key order), then the organization row, and only then
 * the delete, whose cascade reaches tickets last. In-flight writes therefore finish first and
 * later ones wait and then find nothing. Writers whose own orders disagree (adding a team
 * member locks the team before the membership) can still meet this in a deadlock; PostgreSQL
 * aborts one side and withTransactionRetry re-runs it against the new state.
 *
 * Who may delete and the typed name are re-checked under the locks, against the stored state.
 */
export function deleteOrganization(
  db: Database,
  input: DeleteOrganizationInput,
): Promise<DeleteOutcome> {
  const { organizationId } = input;
  return withTransactionRetry(() =>
    runTransaction(
      db,
      async (tx): Promise<DeleteOutcome> => {
        await tx.$queryRaw`SELECT 1 FROM "Membership" WHERE "organizationId" = ${organizationId}::uuid ORDER BY "userId" FOR UPDATE`;
        await tx.$queryRaw`SELECT 1 FROM "Team" WHERE "organizationId" = ${organizationId}::uuid ORDER BY "id" FOR UPDATE`;
        await tx.$queryRaw`SELECT 1 FROM "Tag" WHERE "organizationId" = ${organizationId}::uuid ORDER BY "id" FOR UPDATE`;
        await tx.$queryRaw`SELECT 1 FROM "Customer" WHERE "organizationId" = ${organizationId}::uuid ORDER BY "id" FOR UPDATE`;
        await tx.$queryRaw`SELECT 1 FROM "SlaPolicy" WHERE "organizationId" = ${organizationId}::uuid ORDER BY "id" FOR UPDATE`;
        await tx.$queryRaw`SELECT 1 FROM "SlaTarget" WHERE "organizationId" = ${organizationId}::uuid ORDER BY "id" FOR UPDATE`;
        const [organization] = await tx.$queryRaw<{ name: string; slug: string }[]>`
          SELECT "name", "slug" FROM "Organization" WHERE "id" = ${organizationId}::uuid FOR UPDATE`;
        if (!organization) return { kind: 'gone' };

        const actor = await tx.membership.findUnique({
          where: { organizationId_userId: { organizationId, userId: input.actorUserId } },
          select: { role: true },
        });
        if (!actor) return { kind: 'gone' };
        if (actor.role !== 'OWNER') return { kind: 'not_owner' };
        if (organization.name !== input.confirmationName) return { kind: 'name_mismatch' };

        const counts: DeletedCounts = {
          members: await tx.membership.count({ where: { organizationId } }),
          tickets: await tx.ticket.count({ where: { organizationId } }),
          customers: await tx.customer.count({ where: { organizationId } }),
        };
        // The lasting, append-only record: the cascade below removes the audit entries.
        await tx.organizationDeletion.create({
          data: {
            organizationId,
            slug: organization.slug,
            deletedByUserId: input.actorUserId,
            requestId: input.requestId ?? null,
            memberCount: counts.members,
            ticketCount: counts.tickets,
            customerCount: counts.customers,
          },
        });
        await tx.organization.delete({ where: { id: organizationId } });
        return { kind: 'deleted', slug: organization.slug, counts };
      },
      { timeout: DELETE_TIMEOUT_MS },
    ),
  );
}
