import { dbContext, runWithDbContext } from '@pulsedesk/db';
import { hasPermission, type Permission } from '@pulsedesk/shared';
import type { RequestHandler } from 'express';
import type { AuthService } from '../../modules/auth/auth.service.ts';
import {
  clearSessionCookie,
  readSessionCookie,
  type SessionCookieConfig,
} from '../../modules/auth/session-cookie.ts';
import { getAuth, getTenant, requestMeta, setAuth, setTenant } from '../auth-context.ts';
import { ForbiddenError, UnauthenticatedError } from '../errors.ts';
import { continueIn } from './db-context.ts';

/**
 * Resolves the session cookie (if any) into an AuthContext. It never rejects on its own —
 * requireAuth / requireTenant decide that — but it clears a cookie whose session is no
 * longer valid, so the browser stops sending it.
 *
 * It sets no database context: the session lookup needs none (Session and User are
 * context-free), and routes that replace the caller's identity (login, register, invitation
 * sign-up) must not run as the cookie's user. requireAuth and requireTenant set it.
 */
export function authenticate(
  authService: AuthService,
  cookie: SessionCookieConfig,
): RequestHandler {
  return async (req, res, next) => {
    const token = readSessionCookie(req, cookie);
    if (token === undefined) {
      next();
      return;
    }
    const auth = await authService.authenticate(token);
    if (auth) {
      setAuth(req, auth);
      req.log = req.log.child({ userId: auth.user.id });
    } else {
      clearSessionCookie(res, cookie);
    }
    next();
  };
}

/**
 * Requires a signed-in user, and runs the rest of the chain in that user's database context
 * (authentication → user: the user ID comes only from the validated session).
 */
export const requireAuth: RequestHandler = (req, _res, next) => {
  const auth = getAuth(req);
  if (!auth) {
    next(new UnauthenticatedError());
    return;
  }
  continueIn(dbContext.user(auth.user.id), next);
};

/**
 * Requires a signed-in user with a current membership in the session's active
 * organization, exposes it as the request's TenantContext, and runs the rest of the chain
 * in that organization's database context.
 *
 * Membership → tenant: the membership is read in the user's context; only once it confirms
 * the session's active organization does the chain enter the tenant context. The
 * organization comes from the session, never from the request (path, query, body, headers).
 * A failure (no session, no active organization, no membership) is next(error) and enters
 * no tenant context.
 */
export function requireTenant(authService: AuthService): RequestHandler {
  return async (req, _res, next) => {
    const auth = getAuth(req);
    if (!auth) {
      next(new UnauthenticatedError());
      return;
    }
    const tenant = await runWithDbContext(dbContext.user(auth.user.id), () =>
      authService.resolveTenant(auth, requestMeta(req).requestId),
    );
    setTenant(req, tenant);
    req.log = req.log.child({ organizationId: tenant.organizationId });
    continueIn(dbContext.tenant(tenant.organizationId, tenant.userId), next);
  };
}

/** Coarse role check (docs/architecture/auth-and-sessions.md §6). Mount after requireTenant. */
export function requirePermission(permission: Permission): RequestHandler {
  return (req, _res, next) => {
    const tenant = getTenant(req);
    if (!tenant) {
      next(new UnauthenticatedError());
      return;
    }
    next(
      hasPermission(tenant.role, permission)
        ? undefined
        : new ForbiddenError('Your role in this organization does not allow this action.'),
    );
  };
}
