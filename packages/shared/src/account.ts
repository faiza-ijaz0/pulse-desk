import { z } from 'zod';
import { PASSWORD_MAX_LENGTH, passwordSchema, personNameSchema } from './auth.ts';

// Contracts for /api/v1/account: the signed-in user's own profile, password and sessions.
// Whose account it is always comes from the session, never from the request: the request
// schemas are strict, so a body naming a user, session owner or organization is rejected
// rather than silently ignored (docs/architecture/auth-and-sessions.md).

/* ─── Requests ──────────────────────────────────────────────────────────────── */

/**
 * The current password, re-entered to confirm a sensitive action (password change,
 * ownership transfer, organization deletion). Only bounded, like the login field: a stricter
 * policy later must never stop someone from proving their existing password. Kept exactly as
 * typed (never trimmed). A function so each schema gets its own instance.
 */
export function currentPasswordSchema() {
  return z
    .string({ error: 'Enter your current password' })
    .min(1, 'Enter your current password')
    .max(PASSWORD_MAX_LENGTH, 'Incorrect password');
}

/** `PATCH /account/profile`. The name applies to the account in every organization. */
export const updateProfileRequestSchema = z.strictObject({ name: personNameSchema });
export type UpdateProfileRequest = z.infer<typeof updateProfileRequestSchema>;

/**
 * `POST /account/password`. The new password follows the sign-up policy (`passwordSchema`)
 * and must differ from the current one. "Not your email address" is checked by the API,
 * which knows the email. The current password is only bounded, like the login field: a
 * stricter policy later must never stop someone from proving their existing password.
 * Passwords are kept exactly as typed (never trimmed).
 */
export const changePasswordRequestSchema = z
  .strictObject({
    currentPassword: currentPasswordSchema(),
    newPassword: passwordSchema,
  })
  .refine((value) => value.newPassword !== value.currentPassword, {
    path: ['newPassword'],
    message: 'Choose a password different from your current one',
  });
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;

/** `DELETE /account/sessions/:sessionId`: the opaque handle from the session list. */
export const accountSessionParamsSchema = z.object({
  sessionId: z.uuid({ error: 'Must be a session ID' }),
});

/* ─── Responses ─────────────────────────────────────────────────────────────── */

/** At most this many sessions are listed (most recently active first). */
export const ACCOUNT_SESSION_LIST_LIMIT = 50;

/**
 * One of the user's active sessions, as they may see it. Strict, so a response that leaks
 * a stored field (`tokenHash`, `userId`, `activeOrganizationId`, …) fails validation
 * instead of being silently dropped: the API must build this shape field by field, never
 * pass a database row through.
 */
export const accountSessionSchema = z
  .strictObject({
    /** An opaque handle for revoking the session. Not a credential. */
    id: z.uuid(),
    /** The session making this request. */
    current: z.boolean(),
    createdAt: z.iso.datetime(),
    /** Last activity; recorded at most once a minute, so up to a minute behind. */
    lastSeenAt: z.iso.datetime(),
    /** The absolute end of the session, however active it is. */
    expiresAt: z.iso.datetime(),
    /** When the session ends if unused: lastSeenAt plus the idle timeout (capped at expiresAt). */
    idleExpiresAt: z.iso.datetime(),
    /** A short description of the browser, e.g. "Chrome on Windows"; null if unknown. */
    userAgent: z.string().min(1).max(200).nullable(),
    /** The address the session was started from (the user's own data); null if unknown. */
    ipAddress: z.string().min(1).max(45).nullable(),
  })
  // Compared as instants, not strings: `…00Z` and `…00.000Z` are the same moment.
  .refine((session) => Date.parse(session.lastSeenAt) >= Date.parse(session.createdAt), {
    path: ['lastSeenAt'],
    message: 'lastSeenAt is never before createdAt',
  })
  .refine((session) => Date.parse(session.idleExpiresAt) <= Date.parse(session.expiresAt), {
    path: ['idleExpiresAt'],
    message: 'idleExpiresAt is never after expiresAt',
  });
export type AccountSession = z.infer<typeof accountSessionSchema>;

/** `GET /account/sessions`: the caller's active sessions, at most one marked current. */
export const accountSessionListResponseSchema = z
  .strictObject({
    data: z.array(accountSessionSchema).max(ACCOUNT_SESSION_LIST_LIMIT),
  })
  .refine((list) => list.data.filter((session) => session.current).length <= 1, {
    path: ['data'],
    message: 'At most one session is the current one',
  });
export type AccountSessionListResponse = z.infer<typeof accountSessionListResponseSchema>;

/** `POST /account/sessions/revoke-others`: how many other sessions were ended. */
export const revokeOtherSessionsResponseSchema = z.strictObject({
  revokedCount: z.number().int().nonnegative(),
});
export type RevokeOtherSessionsResponse = z.infer<typeof revokeOtherSessionsResponseSchema>;
