import { randomUUID } from 'node:crypto';
import {
  ACCOUNT_SESSION_LIST_LIMIT,
  accountSessionListResponseSchema,
  accountSessionSchema,
  authSessionSchema,
  problemDetailsSchema,
  revokeOtherSessionsResponseSchema,
} from '@pulsedesk/shared';
import { Router, type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { setAuth, type AuthContext } from '../src/http/auth-context.ts';
import { accountRateLimits, passwordChangeRateLimits } from '../src/http/middleware/rate-limit.ts';
import { createLogger } from '../src/lib/logger.ts';
import { createAccountController } from '../src/modules/account/account.controller.ts';
import type {
  AccountRepository,
  ActiveWindow,
  PasswordChange,
  PasswordChangeOutcome,
  RevokeOutcome,
} from '../src/modules/account/account.repository.ts';
import { accountRoutes } from '../src/modules/account/account.routes.ts';
import { createAccountService } from '../src/modules/account/account.service.ts';
import { hashPassword, verifyPassword } from '../src/modules/auth/password.ts';
import { sessionCookieConfig } from '../src/modules/auth/session-cookie.ts';
import { hashSessionToken } from '../src/modules/auth/session-token.ts';
import {
  describeUserAgent,
  presentIpAddress,
  selectSessionList,
  toAccountSession,
  type SessionRow,
} from '../src/modules/account/session-view.ts';
import { WEB_ORIGIN, buildTestApp, captureLogs } from './helpers.ts';

const NOW = new Date('2026-11-09T12:00:00.000Z');
const IDLE_MS = 720 * 60_000;

function row(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: randomUUID(),
    createdAt: new Date(NOW.getTime() - 3_600_000),
    lastSeenAt: new Date(NOW.getTime() - 60_000),
    expiresAt: new Date(NOW.getTime() + 14 * 86_400_000),
    ipAddress: '203.0.113.7',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
    ...overrides,
  };
}

describe('describeUserAgent', () => {
  it.each([
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
      'Chrome on Windows',
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0',
      'Edge on Windows',
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
      'Safari on macOS',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      'Safari on iOS',
    ],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0', 'Firefox on Linux'],
    [
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
      'Chrome on Android',
    ],
    [
      'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36',
      'Samsung Internet on Android',
    ],
  ])('summarizes %s', (userAgent, expected) => {
    expect(describeUserAgent(userAgent)).toBe(expected);
  });

  it('falls back to the cleaned header for unknown clients, within the contract length', () => {
    expect(describeUserAgent('curl/8.4.0')).toBe('curl/8.4.0');
    expect(describeUserAgent('bot\u0000\n\tname')).toBe('bot name');
    const long = describeUserAgent('x'.repeat(512));
    expect(long).toHaveLength(200);
  });

  it('treats missing or blank headers as unknown', () => {
    expect(describeUserAgent(null)).toBeNull();
    expect(describeUserAgent('')).toBeNull();
    expect(describeUserAgent(' \u0001 ')).toBeNull();
  });
});

describe('presentIpAddress', () => {
  it('keeps valid IPv4 and IPv6 addresses', () => {
    for (const ip of ['203.0.113.7', '::1', '::ffff:127.0.0.1', '2001:db8::1']) {
      expect(presentIpAddress(ip)).toBe(ip);
    }
  });

  it('treats missing, invalid or oversized values as unknown', () => {
    for (const ip of [null, '', 'unknown', '1.2.3', `2001:db8::1%${'x'.repeat(50)}`]) {
      expect(presentIpAddress(ip)).toBeNull();
    }
  });
});

describe('toAccountSession', () => {
  it('builds exactly the contract fields and nothing stored', () => {
    const source = {
      ...row(),
      tokenHash: 'secret-hash',
      userId: randomUUID(),
      activeOrganizationId: randomUUID(),
      revokedAt: null,
    };
    const session = toAccountSession(source, source.id, IDLE_MS);
    expect(accountSessionSchema.parse(session)).toEqual(session);
    expect(Object.keys(session).sort()).toEqual(
      [
        'createdAt',
        'current',
        'expiresAt',
        'id',
        'idleExpiresAt',
        'ipAddress',
        'lastSeenAt',
        'userAgent',
      ].sort(),
    );
    expect(JSON.stringify(session)).not.toContain('secret-hash');
    expect(session.current).toBe(true);
    expect(session.userAgent).toBe('Chrome on Windows');
  });

  it('marks only the given session current', () => {
    expect(toAccountSession(row(), randomUUID(), IDLE_MS).current).toBe(false);
  });

  it('computes the idle expiry, capped at the absolute expiry', () => {
    const open = row();
    expect(toAccountSession(open, open.id, IDLE_MS).idleExpiresAt).toBe(
      new Date(open.lastSeenAt.getTime() + IDLE_MS).toISOString(),
    );
    const ending = row({ expiresAt: new Date(NOW.getTime() + 60_000) });
    expect(toAccountSession(ending, ending.id, IDLE_MS).idleExpiresAt).toBe(
      ending.expiresAt.toISOString(),
    );
  });

  it('never reports lastSeenAt before createdAt, even with clock skew', () => {
    const skewed = row({ lastSeenAt: new Date(NOW.getTime() - 7_200_000) });
    const session = toAccountSession(skewed, skewed.id, IDLE_MS);
    expect(session.lastSeenAt).toBe(skewed.createdAt.toISOString());
    expect(accountSessionSchema.safeParse(session).success).toBe(true);
  });

  it('passes unknown browser and address through as null', () => {
    const unknown = row({ userAgent: null, ipAddress: null });
    const session = toAccountSession(unknown, unknown.id, IDLE_MS);
    expect(session).toMatchObject({ userAgent: null, ipAddress: null });
    expect(accountSessionSchema.safeParse(session).success).toBe(true);
  });
});

describe('selectSessionList', () => {
  const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

  it('always includes the current session, even when it is the least recently active', () => {
    const current = row({ lastSeenAt: ago(600) });
    const others = Array.from({ length: 80 }, (_, i) => row({ lastSeenAt: ago(i) }));
    const list = selectSessionList(current, others);
    expect(list).toHaveLength(ACCOUNT_SESSION_LIST_LIMIT);
    expect(list.filter((s) => s.id === current.id)).toHaveLength(1);
    // The others kept are the most recent 49.
    expect(list.slice(0, -1).map((s) => s.id)).toEqual(others.slice(0, 49).map((s) => s.id));
    expect(list.at(-1)?.id).toBe(current.id);
  });

  it('orders by most recent activity and never duplicates the current session', () => {
    const current = row({ lastSeenAt: ago(5) });
    const newer = row({ lastSeenAt: ago(1) });
    const older = row({ lastSeenAt: ago(10) });
    const list = selectSessionList(current, [older, current, newer]);
    expect(list.map((s) => s.id)).toEqual([newer.id, current.id, older.id]);
  });

  it('returns only the current session when there are no others', () => {
    const current = row();
    expect(selectSessionList(current, [])).toEqual([current]);
  });

  it('yields a list the strict response schema accepts, with exactly one current', () => {
    const current = row({ lastSeenAt: ago(600) });
    const others = Array.from({ length: 70 }, (_, i) =>
      row({ lastSeenAt: ago(i), userAgent: i % 2 ? null : 'curl/8', ipAddress: null }),
    );
    const body = {
      data: selectSessionList(current, others).map((s) => toAccountSession(s, current.id, IDLE_MS)),
    };
    expect(accountSessionListResponseSchema.parse(body).data).toHaveLength(50);
    expect(body.data.filter((s) => s.current)).toHaveLength(1);
  });
});

/* ─── Service and HTTP layer, with an in-memory repository ──────────────────── */

type FakeSession = SessionRow & { userId: string; revokedAt: Date | null };

const USER = { id: randomUUID(), name: 'Ada Lovelace', email: 'ada@example.com' };
const OTHER_USER_ID = randomUUID();

const CURRENT_PASSWORD = 'current password 123';
const NEW_PASSWORD = 'a brand new passphrase';
const SESSION_SECRET = 'unit-test-session-secret-0123456789abcdef';
const currentHash = hashPassword(CURRENT_PASSWORD);

type PasswordState = {
  passwordHash: string;
  created: (PasswordChange['replacement'] & { userId: string })[];
  /** Makes the next changePassword fail like a database error (nothing is applied). */
  failNextChange: boolean;
  /** Emulates another request changing the password right after this one read the hash. */
  swapAfterRead?: string;
};

function fakeRepository(sessions: FakeSession[], password: PasswordState) {
  const isActive = (s: FakeSession, w: ActiveWindow) =>
    s.revokedAt === null && s.expiresAt > w.now && s.lastSeenAt >= w.idleCutoff;
  const calls = { updateName: 0, changePassword: 0 };
  const repository: AccountRepository = {
    findPasswordHash(userId) {
      const read = userId === USER.id ? password.passwordHash : null;
      if (password.swapAfterRead !== undefined) password.passwordHash = password.swapAfterRead;
      return Promise.resolve(read);
    },
    changePassword(input): Promise<PasswordChangeOutcome> {
      calls.changePassword++;
      if (password.failNextChange) {
        password.failNextChange = false;
        return Promise.reject(new Error('simulated database failure'));
      }
      const acting = sessions.find((s) => s.id === input.actingSessionId);
      if (acting?.userId !== input.userId || !isActive(acting, input.window)) {
        return Promise.resolve('acting_ended');
      }
      if (password.passwordHash !== input.verifiedPasswordHash) {
        return Promise.resolve('password_changed');
      }
      password.passwordHash = input.newPasswordHash;
      let revokedOtherSessions = 0;
      for (const s of sessions) {
        if (s.userId === input.userId && s.id !== acting.id && s.revokedAt === null) {
          s.revokedAt = input.window.now;
          revokedOtherSessions++;
        }
      }
      acting.revokedAt = input.window.now;
      password.created.push({ ...input.replacement, userId: input.userId });
      return Promise.resolve({ outcome: 'changed', revokedOtherSessions });
    },
    updateName(userId, name) {
      calls.updateName++;
      return Promise.resolve({ ...USER, id: userId, name }) as never;
    },
    findActiveSession(userId, sessionId, w) {
      const found = sessions.find((s) => s.id === sessionId && s.userId === userId);
      return Promise.resolve(found && isActive(found, w) ? found : null) as never;
    },
    listOtherActiveSessions(userId, excludeId, w, take) {
      return Promise.resolve(
        sessions
          .filter((s) => s.userId === userId && s.id !== excludeId && isActive(s, w))
          .sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime())
          .slice(0, take),
      );
    },
    revokeSession(userId, actingId, targetId, w): Promise<RevokeOutcome> {
      const acting = sessions.find((s) => s.id === actingId && s.userId === userId);
      if (!acting || !isActive(acting, w)) return Promise.resolve('acting_ended');
      const target = sessions.find((s) => s.id === targetId && s.userId === userId);
      if (!target) return Promise.resolve('not_found');
      if (target.id === actingId) return Promise.resolve('current');
      if (!isActive(target, w)) return Promise.resolve('already_ended');
      target.revokedAt = w.now;
      return Promise.resolve('revoked');
    },
    revokeOtherSessions(userId, actingId, w) {
      const acting = sessions.find((s) => s.id === actingId && s.userId === userId);
      if (!acting || !isActive(acting, w)) return Promise.resolve(null);
      let count = 0;
      for (const s of sessions) {
        if (s.userId === userId && s.id !== actingId && isActive(s, w)) {
          s.revokedAt = w.now;
          count++;
        }
      }
      return Promise.resolve(count);
    },
  };
  return { repository, calls };
}

async function setup(
  options: {
    sessions?: FakeSession[];
    limit?: number;
    passwordFailureLimit?: number;
    auth?: boolean;
    env?: Record<string, string>;
    proxyDiagnosticUserIds?: string[];
  } = {},
) {
  const current: FakeSession = { ...row(), userId: USER.id, revokedAt: null };
  const sessions = [current, ...(options.sessions ?? [])];
  const password: PasswordState = {
    passwordHash: await currentHash,
    created: [],
    failNextChange: false,
  };
  const { repository, calls } = fakeRepository(sessions, password);
  const logs = captureLogs();
  const logger = createLogger({ level: 'info', version: 'test', destination: logs.stream });
  const service = createAccountService({
    repository,
    auth: {
      getSession: (ctx) =>
        Promise.resolve({ user: ctx.user, activeOrganization: null, organizations: [] }),
    },
    clock: { now: () => NOW },
    logger,
    config: { idleTimeoutMinutes: 720, sessionSecret: SESSION_SECRET },
  });
  const ctx: AuthContext = {
    sessionId: current.id,
    user: USER,
    activeOrganizationId: null,
    expiresAt: current.expiresAt,
  };
  // Stands in for the authenticate middleware: the context comes from "the cookie".
  const fakeAuthenticate: RequestHandler = (req, _res, next) => {
    if (options.auth !== false) setAuth(req, ctx);
    next();
  };
  const apiRouter = Router();
  apiRouter.use(fakeAuthenticate);
  const { app, env } = buildTestApp({ apiRouter, ...(options.env && { env: options.env }) });
  apiRouter.use(
    accountRoutes(
      createAccountController({
        service,
        cookie: sessionCookieConfig(env),
        clock: { now: () => NOW },
      }),
      {
        writes: accountRateLimits(options.limit ?? 1000),
        passwordFailures: passwordChangeRateLimits(options.passwordFailureLimit ?? 1000),
      },
      { proxyDiagnosticUserIds: options.proxyDiagnosticUserIds ?? [] },
    ),
  );
  const send = (method: 'get' | 'post' | 'patch' | 'delete', path: string) =>
    request(app)[method](`/api/v1${path}`).set('Origin', WEB_ORIGIN);
  return { app, send, sessions, current, calls, logs, ctx, password };
}

const otherSession = (overrides: Partial<FakeSession> = {}): FakeSession => ({
  ...row(),
  userId: USER.id,
  revokedAt: null,
  ...overrides,
});

function expectProblem(res: request.Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(problemDetailsSchema.parse(res.body).code).toBe(code);
}

function securityEvents(logs: ReturnType<typeof captureLogs>) {
  return logs.lines.filter((l) => typeof l.event === 'string');
}

describe('account routes: authentication', () => {
  it('answer 401 to every route without a session', async () => {
    const { send } = await setup({ auth: false });
    for (const [method, path] of [
      ['patch', '/account/profile'],
      ['post', '/account/password'],
      ['get', '/account/sessions'],
      ['post', '/account/sessions/revoke-others'],
      ['delete', `/account/sessions/${randomUUID()}`],
    ] as const) {
      const req = send(method, path);
      const body =
        path === '/account/password'
          ? { currentPassword: CURRENT_PASSWORD, newPassword: NEW_PASSWORD }
          : { name: 'X' };
      const res = await (method === 'get' || method === 'delete' ? req : req.send(body));
      expectProblem(res, 401, 'UNAUTHENTICATED');
    }
  });

  it('refuse every write without the web app’s Origin (CSRF), changing nothing', async () => {
    const other = otherSession();
    const { app, password, current, calls } = await setup({ sessions: [other] });
    const before = password.passwordHash;
    const writes = [
      ['patch', '/account/profile', { name: 'Mallory' }],
      [
        'post',
        '/account/password',
        { currentPassword: CURRENT_PASSWORD, newPassword: NEW_PASSWORD },
      ],
      ['post', '/account/sessions/revoke-others', undefined],
      ['delete', `/account/sessions/${other.id}`, undefined],
    ] as const;
    for (const origin of [undefined, 'https://evil.example']) {
      for (const [method, path, body] of writes) {
        let req = request(app)[method](`/api/v1${path}`);
        if (origin) req = req.set('Origin', origin);
        const res = await (body ? req.send(body) : req);
        expectProblem(res, 403, 'CSRF_ORIGIN_MISMATCH');
      }
    }
    expect(calls).toEqual({ updateName: 0, changePassword: 0 });
    expect(password.passwordHash).toBe(before);
    expect(password.created).toHaveLength(0);
    expect(current.revokedAt).toBeNull();
    expect(other.revokedAt).toBeNull();
  });
});

describe('PATCH /account/profile', () => {
  it('renames the account and returns the session shape, logging without the name', async () => {
    const { send, logs, calls } = await setup();
    const res = await send('patch', '/account/profile').send({ name: '  Ada King  ' }).expect(200);
    expect(authSessionSchema.parse(res.body).user).toEqual({ ...USER, name: 'Ada King' });
    expect(calls.updateName).toBe(1);
    const events = securityEvents(logs);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: 'account.profile_updated', userId: USER.id });
    expect(logs.text()).not.toContain('Ada King');
  });

  it('writes and logs nothing when the name is unchanged', async () => {
    const { send, logs, calls } = await setup();
    await send('patch', '/account/profile').send({ name: USER.name }).expect(200);
    expect(calls.updateName).toBe(0);
    expect(securityEvents(logs)).toHaveLength(0);
  });

  it('answers 400 with field errors for malformed bodies, without changing anything', async () => {
    const { send, calls } = await setup();
    for (const body of [
      {},
      { name: '' },
      { name: '   ' },
      { name: 42 },
      { name: 'a'.repeat(101) },
    ]) {
      const res = await send('patch', '/account/profile').send(body);
      expectProblem(res, 400, 'VALIDATION_FAILED');
    }
    expect(calls.updateName).toBe(0);
  });

  it('rejects any identity field in the body instead of honouring it', async () => {
    const { send, calls } = await setup();
    for (const extra of [{ userId: OTHER_USER_ID }, { id: OTHER_USER_ID }, { email: 'x@y.z' }]) {
      const res = await send('patch', '/account/profile').send({ name: 'Mallory', ...extra });
      expectProblem(res, 400, 'VALIDATION_FAILED');
    }
    expect(calls.updateName).toBe(0);
  });
});

describe('GET /account/sessions', () => {
  it('lists active own sessions only, current marked, in the strict shape', async () => {
    const mine = otherSession({ userAgent: null, ipAddress: null });
    const revoked = otherSession({ revokedAt: new Date(NOW.getTime() - 1000) });
    const expired = otherSession({ expiresAt: new Date(NOW.getTime() - 1000) });
    const idle = otherSession({
      createdAt: new Date(NOW.getTime() - IDLE_MS - 120_000),
      lastSeenAt: new Date(NOW.getTime() - IDLE_MS - 60_000),
    });
    const foreign = otherSession({ userId: OTHER_USER_ID });
    const { send, current } = await setup({ sessions: [mine, revoked, expired, idle, foreign] });

    const res = await send('get', '/account/sessions').expect(200);
    const body = accountSessionListResponseSchema.parse(res.body);
    expect(body.data.map((s) => s.id).sort()).toEqual([current.id, mine.id].sort());
    expect(body.data.filter((s) => s.current).map((s) => s.id)).toEqual([current.id]);
    expect(body.data.find((s) => s.id === mine.id)).toMatchObject({
      userAgent: null,
      ipAddress: null,
    });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('caps the list at 50 and still includes the current session', async () => {
    const many = Array.from({ length: 75 }, () => otherSession({ lastSeenAt: NOW }));
    const { send, current } = await setup({ sessions: many });
    const res = await send('get', '/account/sessions').expect(200);
    const body = accountSessionListResponseSchema.parse(res.body);
    expect(body.data).toHaveLength(50);
    expect(body.data.filter((s) => s.current).map((s) => s.id)).toEqual([current.id]);
  });

  it('answers 401 if the current session ended after authentication', async () => {
    const { send, current } = await setup();
    current.revokedAt = NOW;
    expectProblem(await send('get', '/account/sessions'), 401, 'UNAUTHENTICATED');
  });
});

describe('DELETE /account/sessions/:sessionId', () => {
  it('ends one of the user’s other sessions: 204, logged', async () => {
    const target = otherSession();
    const { send, logs } = await setup({ sessions: [target] });
    await send('delete', `/account/sessions/${target.id}`).expect(204);
    expect(target.revokedAt).toEqual(NOW);
    expect(securityEvents(logs)).toEqual([
      expect.objectContaining({ event: 'account.session_revoked', targetSessionId: target.id }),
    ]);
  });

  it('is idempotent for a session that already ended', async () => {
    const target = otherSession({ revokedAt: new Date(NOW.getTime() - 1000) });
    const { send, logs } = await setup({ sessions: [target] });
    await send('delete', `/account/sessions/${target.id}`).expect(204);
    expect(securityEvents(logs)).toHaveLength(0);
  });

  it('answers 404 for another user’s session, exactly like an unknown ID', async () => {
    const foreign = otherSession({ userId: OTHER_USER_ID });
    const { send, logs } = await setup({ sessions: [foreign] });
    const theirs = await send('delete', `/account/sessions/${foreign.id}`);
    const unknown = await send('delete', `/account/sessions/${randomUUID()}`);
    expectProblem(theirs, 404, 'NOT_FOUND');
    expectProblem(unknown, 404, 'NOT_FOUND');
    expect({ ...theirs.body, instance: null, requestId: null }).toEqual({
      ...unknown.body,
      instance: null,
      requestId: null,
    });
    expect(foreign.revokedAt).toBeNull();
    expect(securityEvents(logs).map((l) => l.event)).toEqual([
      'account.session_revoke_refused',
      'account.session_revoke_refused',
    ]);
  });

  it('refuses to end the current session (409); signing out is /auth/logout', async () => {
    const { send, current } = await setup();
    expectProblem(await send('delete', `/account/sessions/${current.id}`), 409, 'CONFLICT');
    expect(current.revokedAt).toBeNull();
  });

  it('answers 400 for a malformed session ID', async () => {
    const { send } = await setup();
    for (const id of ['not-a-uuid', '123', "1' OR '1'='1"]) {
      const res = await send('delete', `/account/sessions/${encodeURIComponent(id)}`);
      expectProblem(res, 400, 'VALIDATION_FAILED');
    }
  });

  it('answers 401 and ends nothing if the acting session already ended', async () => {
    const target = otherSession();
    const { send, current } = await setup({ sessions: [target] });
    current.revokedAt = NOW;
    expectProblem(await send('delete', `/account/sessions/${target.id}`), 401, 'UNAUTHENTICATED');
    expect(target.revokedAt).toBeNull();
  });
});

describe('POST /account/sessions/revoke-others', () => {
  it('ends every other active session and keeps the current one', async () => {
    const others = [otherSession(), otherSession(), otherSession({ revokedAt: NOW })];
    const foreign = otherSession({ userId: OTHER_USER_ID });
    const { send, current, logs } = await setup({ sessions: [...others, foreign] });
    const res = await send('post', '/account/sessions/revoke-others').expect(200);
    expect(revokeOtherSessionsResponseSchema.parse(res.body)).toEqual({ revokedCount: 2 });
    expect(current.revokedAt).toBeNull();
    expect(foreign.revokedAt).toBeNull();
    expect(securityEvents(logs)).toEqual([
      expect.objectContaining({ event: 'account.other_sessions_revoked', revokedCount: 2 }),
    ]);
  });

  it('answers 0 when there is nothing to end', async () => {
    const { send } = await setup();
    const res = await send('post', '/account/sessions/revoke-others').expect(200);
    expect(res.body).toEqual({ revokedCount: 0 });
  });

  it('ignores a body: nothing in it can pick whose sessions end', async () => {
    const foreign = otherSession({ userId: OTHER_USER_ID });
    const { send } = await setup({ sessions: [foreign] });
    await send('post', '/account/sessions/revoke-others')
      .send({ userId: OTHER_USER_ID, sessionId: foreign.id })
      .expect(200);
    expect(foreign.revokedAt).toBeNull();
  });

  it('answers 401 and ends nothing if the acting session already ended', async () => {
    const other = otherSession();
    const { send, current } = await setup({ sessions: [other] });
    current.revokedAt = NOW;
    expectProblem(await send('post', '/account/sessions/revoke-others'), 401, 'UNAUTHENTICATED');
    expect(other.revokedAt).toBeNull();
  });
});

describe('GET /account/proxy-chain (as mounted by accountRoutes)', () => {
  it('answers only an allowlisted operator; everyone else gets the standard 404', async () => {
    const allowed = await setup({ proxyDiagnosticUserIds: [USER.id] });
    const res = await allowed.send('get', '/account/proxy-chain').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({ forwardedEntries: 0, selectedPosition: 0 });

    const unknownRoute = (await allowed.send('get', '/account/no-such-route')).body as {
      code: string;
    };
    for (const options of [
      { proxyDiagnosticUserIds: [randomUUID()] }, // signed in, not listed
      { proxyDiagnosticUserIds: [] }, // disabled
      { proxyDiagnosticUserIds: [USER.id], auth: false }, // signed out
    ]) {
      const { send } = await setup(options);
      const denied = await send('get', '/account/proxy-chain');
      expect(denied.status).toBe(404);
      expect((denied.body as { code: string }).code).toBe(unknownRoute.code);
      expect(JSON.stringify(denied.body)).not.toMatch(/forwardedEntries|trustedHops/);
    }
  });
});

describe('account security logs', () => {
  it('never contain the client address or any forwarding header', async () => {
    // Documentation-only addresses. With one trusted hop, req.ip is the rightmost entry,
    // which the old security log recorded as ipAddress.
    const forwarded = ['192.0.2.31', '198.51.100.32'];
    const { send, logs, password } = await setup({ env: { TRUST_PROXY_HOPS: '1' } });
    await send('post', '/account/password')
      .set('X-Forwarded-For', forwarded.join(', '))
      .set('x-vercel-forwarded-for', forwarded[0] ?? '')
      .set('x-real-ip', forwarded[0] ?? '')
      .set('Forwarded', `for=${forwarded[1]}`)
      .send(validChange)
      .expect(200);
    await send('patch', '/account/profile')
      .set('X-Forwarded-For', forwarded.join(', '))
      .send({ name: 'Renamed' })
      .expect(200);

    // The session record still keeps the address (unchanged behaviour).
    expect(password.created[0]).toMatchObject({ ipAddress: forwarded[1] });

    const events = securityEvents(logs);
    expect(events.map((l) => l.event)).toEqual([
      'account.password_changed',
      'account.profile_updated',
    ]);
    for (const event of events) expect(event).not.toHaveProperty('ipAddress');
    const text = logs.text();
    for (const address of [...forwarded, '127.0.0.1']) expect(text).not.toContain(address);
  });
});

describe('account rate limits', () => {
  it('limit writes per user, answering 429 problems', async () => {
    const { send } = await setup({ limit: 2 });
    await send('post', '/account/sessions/revoke-others').expect(200);
    await send('patch', '/account/profile').send({ name: 'New' }).expect(200);
    expectProblem(await send('post', '/account/sessions/revoke-others'), 429, 'RATE_LIMITED');
  });

  it('count malformed attempts too, but never the session list', async () => {
    const { send } = await setup({ limit: 1 });
    await send('patch', '/account/profile').send({}).expect(400);
    expectProblem(await send('patch', '/account/profile').send({ name: 'X' }), 429, 'RATE_LIMITED');
    await send('get', '/account/sessions').expect(200);
  });

  it('key the per-user budget on the authenticated user, not the address', async () => {
    // Two users behind different addresses don't share a per-user budget; one user behind
    // two addresses does.
    const limits = accountRateLimits(1);
    const userLimiter = limits[1];
    if (!userLimiter) throw new Error('expected an IP and a user limiter');
    const userA = { ...USER, id: randomUUID() };
    const userB = { ...USER, id: randomUUID() };
    const router = Router();
    router.use((req, _res, next) => {
      const user = req.get('x-test-user') === 'b' ? userB : userA;
      setAuth(req, { sessionId: randomUUID(), user, activeOrganizationId: null, expiresAt: NOW });
      next();
    });
    router.post('/probe', userLimiter, (_req, res) => {
      res.status(204).end();
    });
    const { app } = buildTestApp({ apiRouter: router });
    const probe = (user: 'a' | 'b', ip: string) =>
      request(app)
        .post('/api/v1/probe')
        .set('Origin', WEB_ORIGIN)
        .set('x-test-user', user)
        .set('X-Forwarded-For', ip);
    await probe('a', '198.51.100.1').expect(204);
    await probe('b', '198.51.100.2').expect(204);
    expect((await probe('a', '198.51.100.3')).status).toBe(429);
  });
});

/* ─── Password change ───────────────────────────────────────────────────────── */

const validChange = { currentPassword: CURRENT_PASSWORD, newPassword: NEW_PASSWORD };

/** The session token a response set, if any. */
function newCookie(res: request.Response): string | undefined {
  const header = [res.headers['set-cookie'] ?? []].flat().find((c) => c.startsWith('pd_sid='));
  return header?.slice('pd_sid='.length).split(';')[0];
}

describe('POST /account/password', () => {
  it('changes the hash, signs out every other session, rotates the current one and keeps the user signed in', async () => {
    const other = otherSession();
    const idle = otherSession({ lastSeenAt: new Date(NOW.getTime() - 30 * 24 * 3600_000) });
    const alreadyRevoked = otherSession({ revokedAt: new Date(NOW.getTime() - 60_000) });
    const foreign = otherSession({ userId: randomUUID() });
    const { send, current, password, ctx, logs } = await setup({
      sessions: [other, idle, alreadyRevoked, foreign],
    });
    const res = await send('post', '/account/password').send(validChange).expect(200);

    expect(authSessionSchema.parse(res.body).user).toEqual(USER);
    // A fresh Argon2id hash (established parameters) of the new password.
    expect(password.passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(password.passwordHash, NEW_PASSWORD)).toBe(true);
    expect(await verifyPassword(password.passwordHash, CURRENT_PASSWORD)).toBe(false);

    // D1: the acting session is replaced by one with a new token, the same organization and
    // absolute expiry; the response sets that token as the cookie, with the usual flags.
    expect(current.revokedAt).toEqual(NOW);
    expect(password.created).toHaveLength(1);
    const token = newCookie(res);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(password.created[0]).toMatchObject({
      userId: USER.id,
      tokenHash: hashSessionToken(SESSION_SECRET, token ?? ''),
      activeOrganizationId: ctx.activeOrganizationId,
      expiresAt: ctx.expiresAt,
    });
    const header = [res.headers['set-cookie']].flat().join(';');
    expect(header).toMatch(/HttpOnly/);
    expect(header).toMatch(/SameSite=Lax/);
    expect(header).toMatch(/Path=\//);
    // Every other session of the account ends with the change, idle ones included; an
    // already revoked one keeps its original time, and another user's session is untouched.
    expect(other.revokedAt).toEqual(NOW);
    expect(idle.revokedAt).toEqual(NOW);
    expect(alreadyRevoked.revokedAt).toEqual(new Date(NOW.getTime() - 60_000));
    expect(foreign.revokedAt).toBeNull();
    expect(securityEvents(logs)).toEqual([
      expect.objectContaining({ event: 'account.password_changed', revokedOtherSessions: 2 }),
    ]);
  });

  it('never exposes passwords, hashes or tokens in the response or logs', async () => {
    const { send, password, logs } = await setup();
    const oldHash = password.passwordHash;
    const res = await send('post', '/account/password').send(validChange).expect(200);
    const token = newCookie(res) ?? 'missing';
    const body = JSON.stringify(res.body);
    const text = logs.text();
    for (const secret of [
      CURRENT_PASSWORD,
      NEW_PASSWORD,
      oldHash,
      password.passwordHash,
      token,
      hashSessionToken(SESSION_SECRET, token),
    ]) {
      expect(body).not.toContain(secret);
      expect(text).not.toContain(secret);
    }
    expect(securityEvents(logs)).toEqual([
      expect.objectContaining({
        event: 'account.password_changed',
        userId: USER.id,
        sessionRotated: true,
        revokedOtherSessions: 0,
        level: 'info',
      }),
    ]);
  });

  it('refuses a wrong current password with a 400 field error, changing nothing', async () => {
    const { send, password, current, calls, logs } = await setup();
    const before = password.passwordHash;
    const res = await send('post', '/account/password').send({
      currentPassword: 'not my password!!',
      newPassword: NEW_PASSWORD,
    });
    expectProblem(res, 400, 'VALIDATION_FAILED');
    expect(problemDetailsSchema.parse(res.body).errors).toEqual([
      { path: 'body.currentPassword', message: 'Incorrect password' },
    ]);
    expect(newCookie(res)).toBeUndefined();
    expect(password.passwordHash).toBe(before);
    expect(current.revokedAt).toBeNull();
    expect(calls.changePassword).toBe(0);
    expect(securityEvents(logs)).toEqual([
      expect.objectContaining({
        event: 'account.password_change_refused',
        reason: 'incorrect_password',
        level: 'warn',
      }),
    ]);
    expect(logs.text()).not.toContain('not my password!!');
  });

  it('answers 400 for an invalid new password, changing nothing', async () => {
    const { send, password, current, calls } = await setup();
    const before = password.passwordHash;
    const cases: [object, string][] = [
      [{ currentPassword: CURRENT_PASSWORD, newPassword: 'too short' }, 'body.newPassword'],
      [{ currentPassword: CURRENT_PASSWORD, newPassword: 'x'.repeat(129) }, 'body.newPassword'],
      [{ currentPassword: CURRENT_PASSWORD }, 'body.newPassword'],
      [{ newPassword: NEW_PASSWORD }, 'body.currentPassword'],
      [{ currentPassword: CURRENT_PASSWORD, newPassword: 12345678901234 }, 'body.newPassword'],
      // The account's own email, in any case or padding (the sign-up rule).
      [
        { currentPassword: CURRENT_PASSWORD, newPassword: ` ${USER.email.toUpperCase()} ` },
        'body.newPassword',
      ],
      // Strict: a field naming another account is refused, not ignored.
      [{ ...validChange, userId: OTHER_USER_ID }, 'body'],
    ];
    for (const [body, path] of cases) {
      const res = await send('post', '/account/password').send(body);
      expectProblem(res, 400, 'VALIDATION_FAILED');
      const paths = problemDetailsSchema.parse(res.body).errors?.map((e) => e.path);
      expect(paths, JSON.stringify(body)).toContain(path);
      expect(newCookie(res)).toBeUndefined();
    }
    expect(password.passwordHash).toBe(before);
    expect(current.revokedAt).toBeNull();
    expect(calls.changePassword).toBe(0);
  });

  it('refuses a new password identical to the current one', async () => {
    const { send, calls } = await setup();
    const res = await send('post', '/account/password').send({
      currentPassword: CURRENT_PASSWORD,
      newPassword: CURRENT_PASSWORD,
    });
    expectProblem(res, 400, 'VALIDATION_FAILED');
    expect(problemDetailsSchema.parse(res.body).errors).toEqual([
      { path: 'body.newPassword', message: 'Choose a password different from your current one' },
    ]);
    expect(calls.changePassword).toBe(0);
  });

  it('answers 401 and changes nothing when the session was revoked first', async () => {
    const { send, current, password } = await setup();
    const before = password.passwordHash;
    current.revokedAt = new Date(NOW.getTime() - 1000);
    const res = await send('post', '/account/password').send(validChange);
    expectProblem(res, 401, 'UNAUTHENTICATED');
    expect(newCookie(res)).toBeUndefined();
    expect(password.passwordHash).toBe(before);
    expect(password.created).toHaveLength(0);
  });

  it('answers 401 and changes nothing when the session expired first', async () => {
    const { send, current, password } = await setup();
    const before = password.passwordHash;
    current.expiresAt = new Date(NOW.getTime() - 1000);
    expectProblem(
      await send('post', '/account/password').send(validChange),
      401,
      'UNAUTHENTICATED',
    );
    expect(password.passwordHash).toBe(before);
    expect(password.created).toHaveLength(0);
  });

  it('treats a password changed by another request after verification as incorrect', async () => {
    const { send, password, current, logs } = await setup();
    const theirs = await hashPassword('changed by another session');
    password.swapAfterRead = theirs;
    const res = await send('post', '/account/password').send(validChange);
    expectProblem(res, 400, 'VALIDATION_FAILED');
    expect(problemDetailsSchema.parse(res.body).errors).toEqual([
      { path: 'body.currentPassword', message: 'Incorrect password' },
    ]);
    // The other request's password stands; this session was not rotated.
    expect(password.passwordHash).toBe(theirs);
    expect(current.revokedAt).toBeNull();
    expect(password.created).toHaveLength(0);
    expect(securityEvents(logs)).toEqual([
      expect.objectContaining({ reason: 'password_changed_concurrently', level: 'warn' }),
    ]);
  });

  it('leaves everything unchanged and sets no cookie when the database write fails', async () => {
    const { send, password, current, logs } = await setup();
    const before = password.passwordHash;
    password.failNextChange = true;
    const res = await send('post', '/account/password').send(validChange);
    expectProblem(res, 500, 'INTERNAL_ERROR');
    expect(newCookie(res)).toBeUndefined();
    expect(password.passwordHash).toBe(before);
    expect(current.revokedAt).toBeNull();
    expect(securityEvents(logs).map((e) => e.event)).not.toContain('account.password_changed');
  });
});

describe('password change rate limits', () => {
  it('count failed attempts at the sign-in budget, per user', async () => {
    const { send, password } = await setup({ passwordFailureLimit: 2 });
    const wrong = { currentPassword: 'wrong password 1', newPassword: NEW_PASSWORD };
    await send('post', '/account/password').send(wrong).expect(400);
    await send('post', '/account/password').send(wrong).expect(400);
    expectProblem(await send('post', '/account/password').send(validChange), 429, 'RATE_LIMITED');
    // Even the right password is refused while limited; nothing changed.
    expect(await verifyPassword(password.passwordHash, CURRENT_PASSWORD)).toBe(true);
  });

  it('do not count successful changes against the failure budget', async () => {
    const { send } = await setup({ passwordFailureLimit: 1 });
    const wrong = { currentPassword: 'wrong password 1', newPassword: 'yet another passphrase' };
    await send('post', '/account/password').send(validChange).expect(200);
    // The success left the whole failure budget (1): one failure is still answered…
    await send('post', '/account/password').send(wrong).expect(400);
    // …and only then is the budget spent.
    expectProblem(await send('post', '/account/password').send(wrong), 429, 'RATE_LIMITED');
  });

  it('also apply the account write budget to every attempt', async () => {
    const { send } = await setup({ limit: 1 });
    await send('post', '/account/password').send({}).expect(400);
    expectProblem(await send('post', '/account/password').send(validChange), 429, 'RATE_LIMITED');
  });

  it('key failures per IP and per user separately', async () => {
    const [ipLimiter, userLimiter] = passwordChangeRateLimits(1);
    if (!ipLimiter || !userLimiter) throw new Error('expected an IP and a user limiter');
    const router = Router();
    router.use((req, _res, next) => {
      const id = req.get('x-test-user') === 'b' ? OTHER_USER_ID : USER.id;
      setAuth(req, {
        sessionId: randomUUID(),
        user: { ...USER, id },
        activeOrganizationId: null,
        expiresAt: NOW,
      });
      next();
    });
    router.post('/ip', ipLimiter, (_req, res) => {
      res.status(400).end();
    });
    router.post('/user', userLimiter, (_req, res) => {
      res.status(400).end();
    });
    const { app } = buildTestApp({ apiRouter: router });
    const post = (path: string, user: string) =>
      request(app).post(`/api/v1${path}`).set('Origin', WEB_ORIGIN).set('x-test-user', user);
    // Per IP: after one failure from this address, another user from it is limited too.
    await post('/ip', 'a').expect(400);
    expect((await post('/ip', 'b')).status).toBe(429);
    // Per user: user a is limited; user b, same address, still has its own budget.
    await post('/user', 'a').expect(400);
    expect((await post('/user', 'a')).status).toBe(429);
    await post('/user', 'b').expect(400);
  });
});
