import { auditLogQuerySchema } from '@pulsedesk/shared';
import type { RequestHandler } from 'express';
import { tenantOf } from '../../http/auth-context.ts';
import { parseRequest } from '../../http/validate.ts';
import type { AuditLogService } from './audit-log.service.ts';

export function createAuditLogController(service: AuditLogService) {
  const list: RequestHandler = async (req, res) => {
    const query = parseRequest('query', auditLogQuerySchema, req.query);
    res.json(await service.list(tenantOf(req), query));
  };
  return { list };
}
