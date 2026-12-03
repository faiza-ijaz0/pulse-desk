import { Router, type RequestHandler } from 'express';
import { requirePermission } from '../../http/middleware/authenticate.ts';
import type { createAuditLogController } from './audit-log.controller.ts';

/** Mounted behind requireTenant: the session's active organization, owners and admins only. */
export function auditLogRoutes(
  controller: ReturnType<typeof createAuditLogController>,
  requireTenant: RequestHandler,
): Router {
  const router = Router();
  router.get('/audit-log', requireTenant, requirePermission('audit:read'), controller.list);
  return router;
}
