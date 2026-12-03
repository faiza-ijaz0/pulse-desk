import {
  accountSessionParamsSchema,
  changePasswordRequestSchema,
  updateProfileRequestSchema,
} from '@pulsedesk/shared';
import type { RequestHandler } from 'express';
import { authOf, requestMeta } from '../../http/auth-context.ts';
import { parseRequest } from '../../http/validate.ts';
import type { Clock } from '../../lib/clock.ts';
import { setSessionCookie, type SessionCookieConfig } from '../auth/session-cookie.ts';
import type { AccountService } from './account.service.ts';

/** Mounted behind requireAuth. The account is always the session's own user. */
export function createAccountController(deps: {
  service: AccountService;
  cookie: SessionCookieConfig;
  clock: Clock;
}) {
  const { service, cookie, clock } = deps;

  const updateProfile: RequestHandler = async (req, res) => {
    const input = parseRequest('body', updateProfileRequestSchema, req.body);
    res.json(await service.updateProfile(authOf(req), input, requestMeta(req)));
  };

  /** Rotates the session: the response sets the new cookie, as sign-in does. */
  const changePassword: RequestHandler = async (req, res) => {
    const input = parseRequest('body', changePasswordRequestSchema, req.body);
    const issued = await service.changePassword(authOf(req), input, requestMeta(req));
    setSessionCookie(res, cookie, issued.token, issued.expiresAt, clock.now());
    res.json(issued.session);
  };

  const listSessions: RequestHandler = async (req, res) => {
    res.json(await service.listSessions(authOf(req)));
  };

  const revokeSession: RequestHandler = async (req, res) => {
    const { sessionId } = parseRequest('params', accountSessionParamsSchema, req.params);
    await service.revokeSession(authOf(req), sessionId, requestMeta(req));
    res.status(204).end();
  };

  const revokeOtherSessions: RequestHandler = async (req, res) => {
    res.json(await service.revokeOtherSessions(authOf(req), requestMeta(req)));
  };

  return { updateProfile, changePassword, listSessions, revokeSession, revokeOtherSessions };
}
