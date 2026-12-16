import { randomUUID } from 'node:crypto';
import { currentDbContext, dbContext, type DbContext } from '@pulsedesk/db';
import express, { type ErrorRequestHandler, type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { setAuth, type AuthContext, type TenantContext } from '../src/http/auth-context.ts';
import { NoActiveOrganizationError } from '../src/http/errors.ts';
import { requireAuth, requireTenant } from '../src/http/middleware/authenticate.ts';
import { continueIn } from '../src/http/middleware/db-context.ts';
import { errorHandler } from '../src/http/middleware/error-handler.ts';
import { requestContext } from '../src/http/middleware/request-context.ts';
import { createLogger } from '../src/lib/logger.ts';
import type { AuthService } from '../src/modules/auth/auth.service.ts';
import { captureLogs } from './helpers.ts';

/**
 * The request lifecycle of the database context (Phase 3, M2.4) on a real Express app with
 * the real requireAuth/requireTenant, a stubbed session lookup and no database. What each
 * step sees is recorded with currentDbContext(); the integration test repeats the important
 * cases against PostgreSQL.
 */
type Seen = { step: string; kind: DbContext['kind']; org: string | null; user: string | null };

const describeContext = (step: string): Seen => {
  const context = currentDbContext();
  return {
    step,
    kind: context.kind,
    org: context.kind === 'tenant' ? context.organizationId : null,
    user: context.kind === 'user' || context.kind === 'tenant' ? context.userId : null,
  };
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Session = { userId: string; activeOrganizationId: string | null; member: boolean };

/** The app: X-Test-Session picks a stubbed session (the cookie lookup isn't under test). */
function buildApp(sessions: Record<string, Session>) {
  const seen: Seen[] = [];
  const record = (step: string) => seen.push(describeContext(step));
  const authService = {
    resolveTenant(auth: AuthContext, requestId: string): Promise<TenantContext> {
      record('resolveTenant');
      const session = Object.values(sessions).find((s) => s.userId === auth.user.id)!;
      if (auth.activeOrganizationId === null || !session.member) {
        return Promise.reject(new NoActiveOrganizationError());
      }
      return Promise.resolve({
        organizationId: auth.activeOrganizationId,
        userId: auth.user.id,
        role: 'AGENT',
        requestId,
      });
    },
  } as unknown as AuthService;

  const logs = captureLogs();
  const logger = createLogger({ level: 'silent', version: 'test', destination: logs.stream });
  const app = express();
  app.use(requestContext(logger));
  // Stands in for authenticate: sets the AuthContext only, as authenticate does.
  app.use((req, _res, next) => {
    record('authenticate');
    const session = sessions[req.get('X-Test-Session') ?? ''];
    if (session) {
      setAuth(req, {
        sessionId: randomUUID(),
        user: { id: session.userId, name: 'Test', email: 'test@example.invalid' },
        activeOrganizationId: session.activeOrganizationId,
        expiresAt: new Date(Date.now() + 60_000),
      });
    }
    next();
  });

  const asyncStep =
    (step: string, ms: number): RequestHandler =>
    async (_req, _res, next) => {
      await pause(ms);
      record(step);
      next();
    };
  const respond: RequestHandler = async (req, res) => {
    await pause(Number(req.query.delay ?? 1));
    record('handler');
    res.json(describeContext('handler'));
  };
  const tenant = requireTenant(authService);

  // An anonymous route, a user route and tenant routes with async middleware between.
  app.get('/anonymous', respond);
  app.get('/user', requireAuth, asyncStep('after requireAuth', 2), respond);
  app.get(
    '/tenant',
    requireAuth,
    tenant,
    asyncStep('middleware 1', 3),
    asyncStep('middleware 2', 1),
    respond,
  );
  app.get('/tenant-only', tenant, respond);
  // A client-supplied organization ID in the path, query and a header: never the context.
  app.get('/tenant/:organizationId', tenant, respond);
  // next(error) from async middleware, and a rejected handler promise.
  app.get('/next-error', tenant, async (_req, _res, next) => {
    await pause(2);
    next(new Error('from middleware'));
  });
  app.get('/rejects', tenant, async () => {
    await pause(2);
    throw new Error('from handler');
  });
  // An early response before tenant verification: the tenant step never runs.
  app.get(
    '/early',
    requireAuth,
    (_req, res) => {
      record('early response');
      res.status(204).end();
    },
    tenant,
    respond,
  );
  // A disallowed transition inside the chain (tenant A → tenant B) fails closed.
  app.get(
    '/switch',
    tenant,
    (_req, _res, next) => {
      continueIn(dbContext.tenant(randomUUID(), null), next);
    },
    respond,
  );

  const recordError: ErrorRequestHandler = (error: unknown, req, res, next) => {
    record('error handler');
    errorHandler(error, req, res, next);
  };
  app.use(recordError);
  return { app, seen };
}

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const USER_A = randomUUID();
const USER_B = randomUUID();
const USER_C = randomUUID();
const sessions: Record<string, Session> = {
  a: { userId: USER_A, activeOrganizationId: ORG_A, member: true },
  b: { userId: USER_B, activeOrganizationId: ORG_B, member: true },
  removed: { userId: USER_C, activeOrganizationId: ORG_A, member: false },
};

describe('the database context across the Express chain', () => {
  it('no authentication: no context, anywhere', async () => {
    const { app, seen } = buildApp(sessions);
    const res = await request(app).get('/anonymous').expect(200);
    expect(res.body).toMatchObject({ kind: 'none' });
    expect(seen.map((s) => s.kind)).toEqual(['none', 'none']);
  });

  it('requireAuth: the user context, through async middleware and the handler', async () => {
    const { app, seen } = buildApp(sessions);
    await request(app).get('/user').set('X-Test-Session', 'a').expect(200);
    expect(seen).toEqual([
      { step: 'authenticate', kind: 'none', org: null, user: null },
      { step: 'after requireAuth', kind: 'user', org: null, user: USER_A },
      { step: 'handler', kind: 'user', org: null, user: USER_A },
    ]);
  });

  it('authentication, then membership, then the tenant context to the end of the chain', async () => {
    const { app, seen } = buildApp(sessions);
    const res = await request(app).get('/tenant').set('X-Test-Session', 'a').expect(200);
    expect(res.body).toEqual({ step: 'handler', kind: 'tenant', org: ORG_A, user: USER_A });
    expect(seen.map((s) => `${s.step}: ${s.kind}`)).toEqual([
      'authenticate: none',
      'resolveTenant: user', // the membership is read as the user, before any tenant context
      'middleware 1: tenant',
      'middleware 2: tenant',
      'handler: tenant',
    ]);
  });

  it('requireTenant alone (no requireAuth before it) reads the membership as the user', async () => {
    const { app, seen } = buildApp(sessions);
    await request(app).get('/tenant-only').set('X-Test-Session', 'b').expect(200);
    expect(seen.map((s) => `${s.step}: ${s.kind} ${s.org ?? '-'}`)).toEqual([
      'authenticate: none -',
      'resolveTenant: user -',
      `handler: tenant ${ORG_B}`,
    ]);
  });

  it('a client-supplied organization ID (path, query, header) never becomes the context', async () => {
    const { app } = buildApp(sessions);
    const res = await request(app)
      .get(`/tenant/${ORG_B}?organizationId=${ORG_B}`)
      .set('X-Test-Session', 'a')
      .set('X-Organization-Id', ORG_B)
      .expect(200);
    expect(res.body).toMatchObject({ kind: 'tenant', org: ORG_A });
  });

  it('an unauthorized organization selection: an error, and no tenant context at all', async () => {
    const { app, seen } = buildApp(sessions);
    await request(app).get('/tenant').set('X-Test-Session', 'removed').expect(403);
    await request(app).get('/tenant').expect(401); // not signed in
    expect(seen.filter((s) => s.kind === 'tenant')).toEqual([]);
    expect(seen.map((s) => `${s.step}: ${s.kind}`)).toEqual([
      'authenticate: none',
      'resolveTenant: user',
      'error handler: user', // requireAuth's scope; requireTenant never entered one
      'authenticate: none',
      'error handler: none',
    ]);
  });

  it('next(error) and a rejected handler: the error handler still runs in the tenant context', async () => {
    const { app, seen } = buildApp(sessions);
    await request(app).get('/next-error').set('X-Test-Session', 'a').expect(500);
    await request(app).get('/rejects').set('X-Test-Session', 'b').expect(500);
    expect(seen.filter((s) => s.step === 'error handler')).toEqual([
      { step: 'error handler', kind: 'tenant', org: ORG_A, user: USER_A },
      { step: 'error handler', kind: 'tenant', org: ORG_B, user: USER_B },
    ]);
  });

  it('an early response ends the chain: tenant verification never runs', async () => {
    const { app, seen } = buildApp(sessions);
    await request(app).get('/early').set('X-Test-Session', 'a').expect(204);
    expect(seen.map((s) => `${s.step}: ${s.kind}`)).toEqual([
      'authenticate: none',
      'early response: user',
    ]);
  });

  it('a disallowed transition inside the chain fails closed: 500, the handler never runs', async () => {
    const { app, seen } = buildApp(sessions);
    await request(app).get('/switch').set('X-Test-Session', 'a').expect(500);
    expect(seen.map((s) => s.step)).not.toContain('handler');
    expect(seen.at(-1)).toMatchObject({ step: 'error handler', kind: 'tenant', org: ORG_A });
  });

  it('concurrent requests for different organizations each keep their own context', async () => {
    const { app } = buildApp(sessions);
    const plan = Array.from({ length: 60 }, (_, i) => ({
      session: ['a', 'b', 'a', 'b', 'removed', 'none'][i % 6]!,
      delay: (i * 7) % 11,
    }));
    const responses = await Promise.all(
      plan.map(({ session, delay }) => {
        const req = request(app).get(`/tenant?delay=${delay}`);
        return session === 'none' ? req : req.set('X-Test-Session', session);
      }),
    );
    responses.forEach((res, i) => {
      const { session } = plan[i]!;
      if (session === 'a')
        expect(res.body).toMatchObject({ kind: 'tenant', org: ORG_A, user: USER_A });
      else if (session === 'b')
        expect(res.body).toMatchObject({ kind: 'tenant', org: ORG_B, user: USER_B });
      else expect(res.status).toBe(session === 'removed' ? 403 : 401);
    });
  });

  it('nothing outlives a request: the next anonymous request, and the test itself, see none', async () => {
    const { app } = buildApp(sessions);
    await request(app).get('/tenant').set('X-Test-Session', 'a').expect(200);
    await request(app).get('/rejects').set('X-Test-Session', 'b').expect(500);
    const res = await request(app).get('/anonymous').expect(200);
    expect(res.body).toMatchObject({ kind: 'none' });
    expect(currentDbContext().kind).toBe('none');
  });
});
