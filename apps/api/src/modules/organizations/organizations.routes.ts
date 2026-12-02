import { Router, type RequestHandler } from 'express';
import { requirePermission } from '../../http/middleware/authenticate.ts';
import type { createOrganizationsController } from './organizations.controller.ts';

/**
 * Mounted behind requireTenant: every route acts on the session's active organization, whose
 * ID never comes from the request. Transfer and delete confirm the current password, so they
 * share the failures-only password limiter with password change (`passwordFailures`).
 */
export function organizationsRoutes(
  controller: ReturnType<typeof createOrganizationsController>,
  requireTenant: RequestHandler,
  passwordFailures: RequestHandler[],
): Router {
  const router = Router();
  router.get('/organization', requireTenant, controller.getCurrent);
  router.patch(
    '/organization',
    requireTenant,
    requirePermission('organization:update'),
    controller.update,
  );
  router.delete(
    '/organization',
    requireTenant,
    requirePermission('organization:delete'),
    ...passwordFailures,
    controller.remove,
  );
  // Any member may leave: no permission beyond membership.
  router.post('/organization/leave', requireTenant, controller.leave);
  router.post(
    '/organization/transfer-ownership',
    requireTenant,
    requirePermission('organization:transfer-ownership'),
    ...passwordFailures,
    controller.transferOwnership,
  );
  return router;
}
