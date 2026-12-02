import {
  accountSessionListResponseSchema,
  authSessionSchema,
  revokeOtherSessionsResponseSchema,
  type ChangePasswordRequest,
  type UpdateProfileRequest,
} from '@pulsedesk/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { SESSION_QUERY_KEY } from '@/features/auth/session';
import { ApiError, apiRequest } from '@/lib/api-client';

// The signed-in user's own account (/api/v1/account). Whose account it is comes from the
// session cookie on the server; nothing here sends a user or session owner ID.

export const ACCOUNT_SESSIONS_KEY = ['account', 'sessions'] as const;

/** The API answered 401: this browser's session ended (signed out elsewhere, expired). */
export function isSessionEnded(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

/**
 * The user's active sessions. The server decides which one is current and what is still
 * active, so the list is re-read every minute while the page is open: sessions that expire
 * or are ended from another device disappear on their own.
 */
export function useAccountSessions() {
  return useQuery({
    queryKey: ACCOUNT_SESSIONS_KEY,
    queryFn: ({ signal }) =>
      apiRequest('/api/v1/account/sessions', { schema: accountSessionListResponseSchema, signal }),
    refetchInterval: 60_000,
  });
}

/** Renames the user. The response is the session body, so the shell shows the new name. */
export function useUpdateProfile() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateProfileRequest) =>
      apiRequest('/api/v1/account/profile', {
        method: 'PATCH',
        body: input,
        schema: authSessionSchema,
      }),
    onSuccess: (session) => queryClient.setQueryData(SESSION_QUERY_KEY, session),
  });
}

/**
 * Changes the password. The server rotates this browser's session and sets the new cookie
 * on the response (HttpOnly, never visible here), so the user stays signed in. The session
 * list is re-read because the current session now has a new ID.
 */
export function useChangePassword() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ChangePasswordRequest) =>
      apiRequest('/api/v1/account/password', {
        method: 'POST',
        body: input,
        schema: authSessionSchema,
      }),
    onSuccess: (session) => {
      queryClient.setQueryData(SESSION_QUERY_KEY, session);
      void queryClient.invalidateQueries({ queryKey: ACCOUNT_SESSIONS_KEY });
    },
  });
}

/**
 * Signs one other session out. A 404 means it is already gone (ended or expired since the
 * list was loaded, or never this user's): the outcome the user wanted, so it counts as done.
 * The list is re-read either way.
 */
export function useRevokeSession() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (sessionId: string) => {
      try {
        await apiRequest(`/api/v1/account/sessions/${encodeURIComponent(sessionId)}`, {
          method: 'DELETE',
        });
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) throw error;
      }
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ACCOUNT_SESSIONS_KEY }),
  });
}

/** Signs every other session out; this one stays signed in. */
export function useRevokeOtherSessions() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiRequest('/api/v1/account/sessions/revoke-others', {
        method: 'POST',
        schema: revokeOtherSessionsResponseSchema,
      }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ACCOUNT_SESSIONS_KEY }),
  });
}
