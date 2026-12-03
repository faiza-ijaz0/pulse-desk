import { encodeAuditLogCursor, type AuditLogQuery, type AuditLogResponse } from '@pulsedesk/shared';
import type { TenantContext } from '../../http/auth-context.ts';
import { lookupsFor, toEntry } from './audit-log.mappers.ts';
import type { AuditLogRepository } from './audit-log.repository.ts';

/**
 * The active organization's audit log for owners and admins (the route checks `audit:read`).
 * The organization is the tenant's, never the query's. A page costs one query for the entries
 * and at most one per kind of label (people, teams, tags, customers, SLA policies,
 * invitations, the organization), however many entries it has.
 */
export function createAuditLogService({ repository }: { repository: AuditLogRepository }) {
  return {
    async list(tenant: TenantContext, query: AuditLogQuery): Promise<AuditLogResponse> {
      const rows = await repository.list(tenant.organizationId, query);
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      const labels = await repository.labels(tenant.organizationId, lookupsFor(page));
      return {
        data: page.map((row) => toEntry(row, labels)),
        nextCursor:
          rows.length > query.limit && last
            ? encodeAuditLogCursor({ createdAt: last.createdAt.toISOString(), id: last.id })
            : null,
      };
    },
  };
}

export type AuditLogService = ReturnType<typeof createAuditLogService>;
