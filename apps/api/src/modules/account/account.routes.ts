import { Router, type RequestHandler } from 'express';
import { requireAuth } from '../../http/middleware/authenticate.ts';
import type { createAccountController } from './account.controller.ts';

/**
 * `/account/*`: the signed-in user's own account. These need a session but not an active
 * organization (an account belongs to no single organization). Writes are rate limited per
 * user and per IP (`limits.writes`, every attempt); a password change is also limited on its
 * failures (`limits.passwordFailures`), as strictly as sign-in. Both must run after
 * requireAuth, which supplies the user.
 */
export function accountRoutes(
  controller: ReturnType<typeof createAccountController>,
  limits: { writes: RequestHandler[]; passwordFailures: RequestHandler[] },
): Router {
  const router = Router();
  router.patch('/account/profile', requireAuth, ...limits.writes, controller.updateProfile);
  router.post(
    '/account/password',
    requireAuth,
    ...limits.writes,
    ...limits.passwordFailures,
    controller.changePassword,
  );
  router.get('/account/sessions', requireAuth, controller.listSessions);
  router.post(
    '/account/sessions/revoke-others',
    requireAuth,
    ...limits.writes,
    controller.revokeOtherSessions,
  );
  router.delete(
    '/account/sessions/:sessionId',
    requireAuth,
    ...limits.writes,
    controller.revokeSession,
  );
  return router;
}
