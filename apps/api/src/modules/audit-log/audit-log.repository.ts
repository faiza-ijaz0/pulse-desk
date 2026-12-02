import type { Database, Prisma } from '@pulsedesk/db';
import { AUDIT_ACTIONS_BY_CATEGORY, type AuditLogQuery } from '@pulsedesk/shared';

/**
 * The stored columns an entry is built from. Deliberately not `ipAddress`: it is never read
 * here, so it can't reach a response (decision for M7: IP addresses are not shown).
 */
const entrySelect = {
  id: true,
  action: true,
  actorUserId: true,
  targetType: true,
  targetId: true,
  metadata: true,
  requestId: true,
  createdAt: true,
} as const;

export type AuditRow = {
  id: string;
  action: string;
  actorUserId: string | null;
  targetType: string | null;
  targetId: string | null;
  metadata: Prisma.JsonValue;
  requestId: string | null;
  createdAt: Date;
};

export type LabelLookups = {
  userIds: string[];
  teamIds: string[];
  tagIds: string[];
  customerIds: string[];
  slaPolicyIds: string[];
  invitationIds: string[];
  organization: boolean;
};

export type PersonRow = { id: string; name: string; email: string };

export type Labels = {
  people: Map<string, PersonRow>;
  teams: Map<string, string>;
  tags: Map<string, string>;
  customers: Map<string, string>;
  slaPolicies: Map<string, string>;
  invitations: Map<string, string>;
  organizationName: string | null;
};

/**
 * Every read is pinned to the session's organization: the audit rows themselves, and the
 * teams, tags, customers, SLA policies and invitations they name. People are global accounts,
 * so they are looked up by ID only; every ID asked for comes from this organization's rows.
 */
export function createAuditLogRepository(db: Database) {
  return {
    /** One page, newest first, plus one row to tell whether another page follows. */
    list(organizationId: string, query: AuditLogQuery): Promise<AuditRow[]> {
      const where: Prisma.AuditLogWhereInput = { organizationId };
      if (query.action) where.action = query.action;
      else if (query.category)
        where.action = { in: [...AUDIT_ACTIONS_BY_CATEGORY[query.category]] };
      if (query.actorUserId) where.actorUserId = query.actorUserId;
      if (query.from || query.to) {
        where.createdAt = {
          ...(query.from && { gte: new Date(query.from) }),
          ...(query.to && { lt: new Date(query.to) }),
        };
      }
      const cursor = query.cursor;
      if (cursor) {
        const at = new Date(cursor.createdAt);
        where.AND = [{ OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: cursor.id } }] }];
      }
      return db.auditLog.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: query.limit + 1,
        select: entrySelect,
      });
    },

    /** Current names for everything a page refers to: at most one query per kind. */
    async labels(organizationId: string, lookups: LabelLookups): Promise<Labels> {
      const scoped = { organizationId };
      const byId = (rows: { id: string; name: string }[]) =>
        new Map(rows.map((row) => [row.id, row.name]));
      const [people, teams, tags, customers, slaPolicies, invitations, organization] =
        await Promise.all([
          lookups.userIds.length === 0
            ? []
            : db.user.findMany({
                where: { id: { in: lookups.userIds } },
                select: { id: true, name: true, email: true },
              }),
          lookups.teamIds.length === 0
            ? []
            : db.team.findMany({
                where: { ...scoped, id: { in: lookups.teamIds } },
                select: { id: true, name: true },
              }),
          lookups.tagIds.length === 0
            ? []
            : db.tag.findMany({
                where: { ...scoped, id: { in: lookups.tagIds } },
                select: { id: true, name: true },
              }),
          lookups.customerIds.length === 0
            ? []
            : db.customer.findMany({
                where: { ...scoped, id: { in: lookups.customerIds } },
                select: { id: true, name: true, email: true },
              }),
          lookups.slaPolicyIds.length === 0
            ? []
            : db.slaPolicy.findMany({
                where: { ...scoped, id: { in: lookups.slaPolicyIds } },
                select: { id: true, name: true },
              }),
          lookups.invitationIds.length === 0
            ? []
            : db.invitation.findMany({
                where: { ...scoped, id: { in: lookups.invitationIds } },
                select: { id: true, email: true },
              }),
          lookups.organization
            ? db.organization.findUnique({ where: { id: organizationId }, select: { name: true } })
            : null,
        ]);
      return {
        people: new Map(people.map((person) => [person.id, person])),
        teams: byId(teams),
        tags: byId(tags),
        customers: new Map(customers.map((c) => [c.id, c.name ?? c.email])),
        slaPolicies: byId(slaPolicies),
        invitations: new Map(invitations.map((i) => [i.id, i.email])),
        organizationName: organization?.name ?? null,
      };
    },
  };
}

export type AuditLogRepository = ReturnType<typeof createAuditLogRepository>;
