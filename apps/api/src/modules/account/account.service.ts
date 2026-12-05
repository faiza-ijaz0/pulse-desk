import {
  ACCOUNT_SESSION_LIST_LIMIT,
  type AccountSessionListResponse,
  type AuthSession,
  type ChangePasswordRequest,
  type RevokeOtherSessionsResponse,
  type UpdateProfileRequest,
} from '@pulsedesk/shared';
import type { AuthContext, RequestMeta } from '../../http/auth-context.ts';
import {
  ConflictError,
  NotFoundError,
  UnauthenticatedError,
  ValidationError,
} from '../../http/errors.ts';
import type { Clock } from '../../lib/clock.ts';
import type { Logger } from '../../lib/logger.ts';
import type { AuthService, IssuedSession } from '../auth/auth.service.ts';
import { hashPassword, verifyPassword } from '../auth/password.ts';
import { generateSessionToken, hashSessionToken } from '../auth/session-token.ts';
import type { AccountRepository, ActiveWindow } from './account.repository.ts';
import { selectSessionList, toAccountSession } from './session-view.ts';

const MINUTE = 60_000;

export type AccountServiceDeps = {
  repository: AccountRepository;
  auth: Pick<AuthService, 'getSession'>;
  clock: Clock;
  logger: Logger;
  config: { idleTimeoutMinutes: number; sessionSecret: string };
};

/** Same field error for a wrong current password and one changed concurrently. */
const incorrectCurrentPassword = () =>
  new ValidationError([{ path: 'body.currentPassword', message: 'Incorrect password' }]);

/**
 * The signed-in user's own account. Every method takes the AuthContext built by the
 * authenticate middleware: whose account, and which session is "current", come only from
 * the validated cookie, never from the request body or URL.
 *
 * Security events are structured log lines (`event: 'account.*'`), not audit rows: the audit
 * log is per organization, and an account belongs to none in particular.
 */
export function createAccountService({
  repository,
  auth,
  clock,
  logger,
  config,
}: AccountServiceDeps) {
  const idleTimeoutMs = config.idleTimeoutMinutes * MINUTE;

  function activeWindow(): ActiveWindow {
    const now = clock.now();
    return { now, idleCutoff: new Date(now.getTime() - idleTimeoutMs) };
  }

  function securityLog(
    event: string,
    ctx: AuthContext,
    meta: RequestMeta,
    fields = {},
    level: 'info' | 'warn' = 'info',
  ) {
    logger[level](
      {
        event,
        userId: ctx.user.id,
        sessionId: ctx.sessionId,
        requestId: meta.requestId,
        ipAddress: meta.ipAddress ?? null,
        ...fields,
      },
      'Account security event',
    );
  }

  return {
    /**
     * Changes the password after verifying the current one, signs out every other session
     * of the account, and rotates the acting session (D1): the response carries a new token
     * and the old one stops working; the user stays signed in here. Every refusal is a 400
     * field error or a 401 for a session that already ended; nothing is changed in either
     * case.
     */
    async changePassword(
      ctx: AuthContext,
      input: ChangePasswordRequest,
      meta: RequestMeta,
    ): Promise<IssuedSession> {
      // The sign-up rule the shared schema leaves to the API, which knows the email.
      if (input.newPassword.trim().toLowerCase() === ctx.user.email) {
        throw new ValidationError([
          { path: 'body.newPassword', message: 'Your password can’t be your email address' },
        ]);
      }

      const storedHash = await repository.findPasswordHash(ctx.user.id);
      if (storedHash === null) throw new UnauthenticatedError();
      if (!(await verifyPassword(storedHash, input.currentPassword))) {
        securityLog(
          'account.password_change_refused',
          ctx,
          meta,
          { reason: 'incorrect_password' },
          'warn',
        );
        throw incorrectCurrentPassword();
      }

      const newPasswordHash = await hashPassword(input.newPassword);
      const token = generateSessionToken();
      const outcome = await repository.changePassword({
        userId: ctx.user.id,
        actingSessionId: ctx.sessionId,
        window: activeWindow(),
        verifiedPasswordHash: storedHash,
        newPasswordHash,
        replacement: {
          tokenHash: hashSessionToken(config.sessionSecret, token),
          activeOrganizationId: ctx.activeOrganizationId,
          // Rotation keeps the absolute lifetime cap, as organization switching does.
          expiresAt: ctx.expiresAt,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
        },
      });
      if (outcome === 'acting_ended') throw new UnauthenticatedError();
      if (outcome === 'password_changed') {
        securityLog(
          'account.password_change_refused',
          ctx,
          meta,
          { reason: 'password_changed_concurrently' },
          'warn',
        );
        throw incorrectCurrentPassword();
      }

      securityLog('account.password_changed', ctx, meta, {
        sessionRotated: true,
        revokedOtherSessions: outcome.revokedOtherSessions,
      });
      return { token, expiresAt: ctx.expiresAt, session: await auth.getSession(ctx) };
    },

    /** Renames the account. The same name is a no-op: nothing is written or logged. */
    async updateProfile(
      ctx: AuthContext,
      input: UpdateProfileRequest,
      meta: RequestMeta,
    ): Promise<AuthSession> {
      if (input.name === ctx.user.name) return auth.getSession(ctx);
      const user = await repository.updateName(ctx.user.id, input.name);
      // The name itself is personal data and stays out of the logs.
      securityLog('account.profile_updated', ctx, meta, { fields: ['name'] });
      return auth.getSession({ ...ctx, user });
    },

    /**
     * The user's active sessions: the current one always, plus the most recently active
     * others, at most ACCOUNT_SESSION_LIST_LIMIT in all.
     */
    async listSessions(ctx: AuthContext): Promise<AccountSessionListResponse> {
      const window = activeWindow();
      const current = await repository.findActiveSession(ctx.user.id, ctx.sessionId, window);
      // Ended between authentication and now (signed out elsewhere at the same moment).
      if (!current) throw new UnauthenticatedError();
      const others = await repository.listOtherActiveSessions(
        ctx.user.id,
        ctx.sessionId,
        window,
        ACCOUNT_SESSION_LIST_LIMIT - 1,
      );
      return {
        data: selectSessionList(current, others).map((row) =>
          toAccountSession(row, ctx.sessionId, idleTimeoutMs),
        ),
      };
    },

    /**
     * Ends one of the user's other sessions. Another user's session answers 404 exactly like
     * an unknown ID. Ending one that already ended is a no-op (idempotent). The current
     * session is refused: signing out is POST /auth/logout, which also clears the cookie.
     */
    async revokeSession(ctx: AuthContext, sessionId: string, meta: RequestMeta): Promise<void> {
      const outcome = await repository.revokeSession(
        ctx.user.id,
        ctx.sessionId,
        sessionId,
        activeWindow(),
      );
      switch (outcome) {
        case 'revoked':
          securityLog('account.session_revoked', ctx, meta, { targetSessionId: sessionId });
          return;
        case 'already_ended':
          return;
        case 'current':
          throw new ConflictError('This is the session you are using. Sign out instead.');
        case 'not_found':
          securityLog('account.session_revoke_refused', ctx, meta, {
            targetSessionId: sessionId,
            reason: 'not_found',
          });
          throw new NotFoundError('Session');
        case 'acting_ended':
          throw new UnauthenticatedError();
      }
    },

    /** Ends every other active session of the user; the current one stays signed in. */
    async revokeOtherSessions(
      ctx: AuthContext,
      meta: RequestMeta,
    ): Promise<RevokeOtherSessionsResponse> {
      const revokedCount = await repository.revokeOtherSessions(
        ctx.user.id,
        ctx.sessionId,
        activeWindow(),
      );
      if (revokedCount === null) throw new UnauthenticatedError();
      securityLog('account.other_sessions_revoked', ctx, meta, { revokedCount });
      return { revokedCount };
    },
  };
}

export type AccountService = ReturnType<typeof createAccountService>;
