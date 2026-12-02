import { auditLogResponseSchema } from '@pulsedesk/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { apiRequest } from '@/lib/api-client';
import { apiQuery, type AuditFilters } from './filters';

/**
 * The audit log for the active organization, newest first, a page at a time ("Load more").
 * The organization is the session's; only filters and the server's opaque cursor are sent.
 */
export function useAuditLog(filters: AuditFilters, enabled: boolean) {
  const query = apiQuery(filters).toString();
  return useInfiniteQuery({
    queryKey: ['audit-log', query],
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams(query);
      if (pageParam) params.set('cursor', pageParam);
      const search = params.toString();
      return apiRequest(`/api/v1/audit-log${search ? `?${search}` : ''}`, {
        schema: auditLogResponseSchema,
        signal,
      });
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled,
  });
}
