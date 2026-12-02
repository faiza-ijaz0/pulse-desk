import {
  deleteOrganizationRequestSchema,
  transferOwnershipRequestSchema,
  updateOrganizationRequestSchema,
} from '@pulsedesk/shared';
import type { RequestHandler } from 'express';
import { requestMeta, tenantOf } from '../../http/auth-context.ts';
import { parseRequest } from '../../http/validate.ts';
import type { MembersService } from '../members/members.service.ts';
import type { OrganizationsService } from './organizations.service.ts';

/** The session's active organization: its settings and its lifecycle (leave, transfer, delete). */
export function createOrganizationsController(deps: {
  organizations: OrganizationsService;
  members: MembersService;
}) {
  const { organizations, members } = deps;

  const getCurrent: RequestHandler = async (req, res) => {
    res.json(await organizations.getCurrent(tenantOf(req)));
  };

  const update: RequestHandler = async (req, res) => {
    const input = parseRequest('body', updateOrganizationRequestSchema, req.body);
    res.json(await organizations.update(tenantOf(req), input, requestMeta(req)));
  };

  const leave: RequestHandler = async (req, res) => {
    await members.leave(tenantOf(req), requestMeta(req));
    res.status(204).end();
  };

  const transferOwnership: RequestHandler = async (req, res) => {
    const input = parseRequest('body', transferOwnershipRequestSchema, req.body);
    await members.transferOwnership(tenantOf(req), input, requestMeta(req));
    res.status(204).end();
  };

  const remove: RequestHandler = async (req, res) => {
    const input = parseRequest('body', deleteOrganizationRequestSchema, req.body);
    await organizations.delete(tenantOf(req), input, requestMeta(req));
    res.status(204).end();
  };

  return { getCurrent, update, leave, transferOwnership, remove };
}
