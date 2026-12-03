import {
  organizationSchema,
  tagSchema,
  type CreateTagInput,
  type DeleteOrganizationRequest,
  type TransferOwnershipRequest,
  type UpdateOrganizationRequest,
  type UpdateTagRequest,
} from '@pulsedesk/shared';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { SESSION_QUERY_KEY, fetchSession, replaceSession } from '@/features/auth/session';
import { apiRequest } from '@/lib/api-client';

export function useOrganization() {
  return useQuery({
    queryKey: ['organization'],
    queryFn: ({ signal }) =>
      apiRequest('/api/v1/organization', { schema: organizationSchema, signal }),
  });
}

/**
 * Updates the organization's settings (name, auto-close). The session lists organization
 * names (workspace switcher), so it is refreshed too.
 */
export function useUpdateOrganization() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateOrganizationRequest) =>
      apiRequest('/api/v1/organization', {
        method: 'PATCH',
        body: input,
        schema: organizationSchema,
      }),
    onSuccess: (organization) => {
      queryClient.setQueryData(['organization'], organization);
      void queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY });
    },
  });
}

// Tag lists are read with useTagOptions (features/tickets/api), shared with ticket filters
// and the tag editor. Changes wait for the server, then refresh tags and tickets (a rename
// or delete changes the tags shown on tickets).
function useTagMutation<Input>(request: (input: Input) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: request,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['tags'] });
      void queryClient.invalidateQueries({ queryKey: ['tickets'] });
    },
  });
}

export function useCreateTag() {
  return useTagMutation((input: CreateTagInput) =>
    apiRequest('/api/v1/tags', { method: 'POST', body: input, schema: tagSchema }),
  );
}

export function useUpdateTag() {
  return useTagMutation(({ tagId, ...input }: UpdateTagRequest & { tagId: string }) =>
    apiRequest(`/api/v1/tags/${tagId}`, { method: 'PATCH', body: input, schema: tagSchema }),
  );
}

export function useDeleteTag() {
  return useTagMutation((tagId: string) =>
    apiRequest(`/api/v1/tags/${tagId}`, { method: 'DELETE' }),
  );
}

// ───────────────────────── Organization lifecycle ─────────────────────────
// The organization is never named in these requests: the API acts on the session's active one.

/**
 * After leaving or deleting the active organization, the session no longer has one. Re-read
 * it and drop everything cached for the old organization; RequireAuth then shows "Choose an
 * organization" (or "No organization access"). If the session can't be read right now, just
 * mark it stale so it is re-read on the next render.
 */
async function forgetActiveOrganization(queryClient: QueryClient): Promise<void> {
  try {
    replaceSession(queryClient, await fetchSession());
  } catch {
    await queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY });
  }
}

export function useLeaveOrganization() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: () => apiRequest('/api/v1/organization/leave', { method: 'POST' }),
    // Here, not in a mutate() callback: replacing the session unmounts the page that asked,
    // and TanStack skips mutate() callbacks of unmounted components.
    onSuccess: async () => {
      await forgetActiveOrganization(queryClient);
      void navigate('/dashboard', { replace: true });
    },
  });
}

/** The caller becomes an admin, so the session (role) and the member list are re-read. */
export function useTransferOwnership() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: TransferOwnershipRequest) =>
      apiRequest('/api/v1/organization/transfer-ownership', { method: 'POST', body: input }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: ['members'] });
    },
  });
}

export function useDeleteOrganization() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: (input: DeleteOrganizationRequest) =>
      apiRequest('/api/v1/organization', { method: 'DELETE', body: input }),
    // As for leaving: whichever organization is picked next opens on its dashboard.
    onSuccess: async () => {
      await forgetActiveOrganization(queryClient);
      void navigate('/dashboard', { replace: true });
    },
  });
}
