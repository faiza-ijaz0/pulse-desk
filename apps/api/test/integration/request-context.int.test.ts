import {
  createPrismaClient,
  currentDbContext,
  dbContext,
  runWithDbContext,
  type Database,
  type DbContextViolation,
} from '@pulsedesk/db';
import { createInvitationResponseSchema } from '@pulsedesk/shared';
import { Router, type ErrorRequestHandler, type RequestHandler } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiRouter } from '../../src/api-router.ts';
import { createApp } from '../../src/app.ts';
import { requireAuth, requireTenant } from '../../src/http/middleware/authenticate.ts';
import { createLogger } from '../../src/lib/logger.ts';
import { createAuthRepository } from '../../src/modules/auth/auth.repository.ts';
import { createAuthService } from '../../src/modules/auth/auth.service.ts';
import { databaseReadinessCheck } from '../../src/modules/health/health.service.ts';
import { captureLogs, testEnv } from '../helpers.ts';
import {
  PASSWORD,
  browser,
  cleanupTestData,
  createFixtureTestDb,
  type FixtureDatabase,
  registerOwner,
  testDatabaseUrl,
  uniqueEmail,
  type Browser,
  type RegisteredOwner,
} from './helpers.ts';

/**
 * The HTTP request lifecycle of the database context (Phase 3, M2.4) against PostgreSQL.
 *
 * The whole production composition (createApp + createApiRouter) runs on a client that
 * applies the context and enforces violations: a request that reaches the database in the
 * wrong context fails with a 500, so every 2xx here is a request whose every query had the
 * right context. Probe routes, mounted after the API router behind the real
 * requireAuth/requireTenant, read what PostgreSQL itself sees (`current_setting`).
 */
const violations: DbContextViolation[] = [];
let db: Database; // enforce + apply, one connection: any leak would show on the next request
let cleanupDb: FixtureDatabase;

type Probe = { kind: string; org: string; user: string; pid: number };

/** What the connection carries for this query, read in the request's own context. */
async function probe(): Promise<Probe> {
  const [row] = await db.$queryRaw<{ org: string | null; user: string | null; pid: number }[]>`
    SELECT current_setting('app.org_id', true) AS org, current_setting('app.user_id', true) AS "user",
           pg_backend_pid() AS pid`;
  return {
    kind: currentDbContext().kind,
    org: row!.org ?? '',
    user: row!.user ?? '',
    pid: row!.pid,
  };
}

/** The pooled connection's state between requests (outside any request, as a system read). */
const between = () => runWithDbContext(dbContext.system('health'), probe);

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function buildApp() {
  const env = testEnv({
    DATABASE_URL: testDatabaseUrl(),
    RATE_LIMIT_AUTH_PER_15_MINUTES: '1000',
    RATE_LIMIT_ACCOUNT_PER_15_MINUTES: '1000',
  });
  const logs = captureLogs();
  const logger = createLogger({ level: 'info', version: 'test', destination: logs.stream });
  const clock = { now: () => new Date() };
  const authService = createAuthService({
    repository: createAuthRepository(db),
    clock,
    logger,
    config: {
      sessionSecret: env.SESSION_SECRET,
      idleTimeoutMinutes: env.SESSION_IDLE_TIMEOUT_MINUTES,
      absoluteTimeoutDays: env.SESSION_ABSOLUTE_TIMEOUT_DAYS,
    },
  });
  const tenant = requireTenant(authService);
  const asyncStep: RequestHandler = async (_req, _res, next) => {
    await pause(2);
    await probe(); // a query in the middle of the chain, on the shared connection
    next();
  };
  const respond: RequestHandler = async (_req, res) => {
    await pause(1);
    res.json(await probe());
  };
  const probes = Router();
  probes.get('/probe/anonymous', async (_req, res) => {
    const sessions = await db.session.count(); // context-free: allowed without a context
    const raw = await db.$queryRaw`SELECT 1`.then(
      () => 'ran',
      (error: unknown) => (error instanceof Error ? error.name : 'error'),
    );
    res.json({ kind: currentDbContext().kind, counted: sessions >= 0, raw });
  });
  probes.get('/probe/user', requireAuth, asyncStep, respond);
  probes.get('/probe/tenant', tenant, asyncStep, asyncStep, respond);
  probes.get('/probe/tenant/:organizationId', tenant, respond);
  probes.get('/probe/next-error', tenant, async (_req, _res, next) => {
    await probe();
    next(new Error('from middleware'));
  });
  probes.get('/probe/rejects', tenant, async () => {
    await probe();
    throw new Error('from handler');
  });
  // The error handler queries too: it runs in the failed request's context.
  // Other errors (a 401 before any context, say) go on to the app's real error handler.
  const probeErrors: ErrorRequestHandler = async (error, _req, res, next) => {
    if (currentDbContext().kind !== 'tenant') {
      next(error);
      return;
    }
    res.status(500).json(await probe());
  };
  probes.use(probeErrors);

  const apiRouter = Router();
  apiRouter.use(createApiRouter({ env, db, logger, clock }));
  apiRouter.use(probes);
  const app = createApp({
    env,
    logger,
    clock,
    apiRouter,
    checkDatabase: databaseReadinessCheck(db),
  });
  return { app, logs };
}

let app: ReturnType<typeof buildApp>['app'];
let ownerA: RegisteredOwner;
let ownerB: RegisteredOwner;

beforeAll(async () => {
  db = createPrismaClient({
    connectionString: testDatabaseUrl(),
    tenantGuard: true,
    maxConnections: 1,
    dbContext: { apply: 'on', violations: 'enforce', onViolation: (v) => violations.push(v) },
  });
  cleanupDb = createFixtureTestDb();
  ({ app } = buildApp());
  // Registration itself runs on the enforcing client: the first proof (tenant context of the
  // new organization, then the user's context for the session).
  ownerA = await registerOwner(app, 'ctx-a');
  ownerB = await registerOwner(app, 'ctx-b');
});

afterAll(async () => {
  await cleanupTestData(cleanupDb);
  await Promise.all([db.$disconnect(), cleanupDb.$disconnect()]);
});

describe('request context on an enforcing, context-applying client (runtime role)', () => {
  it('no authentication: no context; context-free reads run, raw SQL is refused', async () => {
    const res = await browser(app).get('/api/v1/probe/anonymous').expect(200);
    expect(res.body).toEqual({ kind: 'none', counted: true, raw: 'DbContextViolationError' });
  });

  it('authentication → user: app.user_id only, through async middleware', async () => {
    const res = await ownerA.client.get('/api/v1/probe/user').expect(200);
    expect(res.body).toMatchObject({ kind: 'user', org: '', user: ownerA.userId });
  });

  it('membership → tenant: PostgreSQL sees the session`s organization to the end of the chain', async () => {
    const res = await ownerA.client.get('/api/v1/probe/tenant').expect(200);
    expect(res.body).toMatchObject({
      kind: 'tenant',
      org: ownerA.organizationId,
      user: ownerA.userId,
    });
  });

  it('a client-supplied organization ID (path, query, header) never becomes the context', async () => {
    const res = await ownerA.client
      .get(`/api/v1/probe/tenant/${ownerB.organizationId}?organizationId=${ownerB.organizationId}`)
      .set('X-Organization-Id', ownerB.organizationId)
      .expect(200);
    expect(res.body).toMatchObject({ kind: 'tenant', org: ownerA.organizationId });
  });

  it('an organization the user may not use: refused, before any tenant context', async () => {
    // Switching to someone else's organization is a 404 (no probing), and changes nothing.
    await ownerA.client
      .post('/api/v1/auth/active-organization', { organizationId: ownerB.organizationId })
      .expect(404);
    await browser(app).get('/api/v1/probe/tenant').expect(401);
    const res = await ownerA.client.get('/api/v1/probe/tenant').expect(200);
    expect(res.body).toMatchObject({ org: ownerA.organizationId });
  });

  it('next(error) and a rejected handler: the error handler queries in the same tenant context', async () => {
    const fromMiddleware = await ownerA.client.get('/api/v1/probe/next-error').expect(500);
    const fromHandler = await ownerB.client.get('/api/v1/probe/rejects').expect(500);
    expect(fromMiddleware.body).toMatchObject({ kind: 'tenant', org: ownerA.organizationId });
    expect(fromHandler.body).toMatchObject({ kind: 'tenant', org: ownerB.organizationId });
  });

  it('concurrent requests for two organizations on one connection: each sees only its own', async () => {
    const clients: [Browser, string][] = [
      [ownerA.client, ownerA.organizationId],
      [ownerB.client, ownerB.organizationId],
    ];
    const plan = Array.from({ length: 40 }, (_, i) => clients[i % 3 === 0 ? 1 : 0]!);
    const responses = await Promise.all(plan.map(([client]) => client.get('/api/v1/probe/tenant')));
    responses.forEach((res, i) => {
      expect(res.status).toBe(200);
      expect((res.body as Probe).org).toBe(plan[i]![1]);
    });
    expect(new Set(responses.map((res) => (res.body as Probe).pid)).size).toBe(1);
  });

  it('no context survives a request: after successes, errors and early 401s, the connection is clean', async () => {
    await ownerA.client.get('/api/v1/probe/tenant').expect(200);
    await ownerB.client.get('/api/v1/probe/rejects').expect(500);
    await browser(app).get('/api/v1/probe/tenant').expect(401);
    expect(await between()).toMatchObject({ kind: 'system', org: '', user: '' });
    expect(currentDbContext().kind).toBe('none');
  });

  it('the real routes run with no violation: user, tenant, anonymous and system boundaries', async () => {
    const before = violations.length;
    const { client, organizationId } = ownerA;
    const expectStatus = async (req: Promise<request.Response>, status: number) => {
      const res = await req;
      expect(res.status, `${res.status} ${JSON.stringify(res.body)}`).toBe(status);
      return res;
    };

    // Explicit system operation: readiness.
    await expectStatus(request(app).get('/health/ready'), 200);
    // User-only routes.
    await expectStatus(client.get('/api/v1/auth/session'), 200);
    await expectStatus(client.get('/api/v1/account/sessions'), 200);
    // Tenant routes, reads and writes.
    await expectStatus(client.get('/api/v1/organization'), 200);
    await expectStatus(client.get('/api/v1/members'), 200);
    const tag = await expectStatus(client.post('/api/v1/tags', { name: 'ctx-tag' }), 201);
    await expectStatus(client.delete(`/api/v1/tags/${(tag.body as { id: string }).id}`), 204);
    await expectStatus(
      client.post('/api/v1/tickets', {
        subject: 'Context ticket',
        priority: 'HIGH',
        customer: { email: 'ctx-customer@example.com' },
        message: 'Hello',
      }),
      201,
    );
    await expectStatus(client.get('/api/v1/tickets'), 200);
    await expectStatus(client.get('/api/v1/audit-log'), 200);

    // Invitations: create (tenant), preview and sign-up (anonymous, by token), accept by a
    // signed-in user (user → invitation-by-token), then the session moves organization.
    const invite = async (email: string) =>
      createInvitationResponseSchema.parse(
        (await expectStatus(client.post('/api/v1/invitations', { email, role: 'AGENT' }), 201))
          .body,
      ).token;
    const newcomer = uniqueEmail('ctx-newcomer');
    const newToken = await invite(newcomer);
    await expectStatus(browser(app).post('/api/v1/invitations/preview', { token: newToken }), 200);
    const joined = browser(app);
    await expectStatus(
      joined.post('/api/v1/invitations/register', {
        token: newToken,
        name: 'Newcomer',
        password: PASSWORD,
      }),
      201,
    );
    expect(((await expectStatus(joined.get('/api/v1/probe/tenant'), 200)).body as Probe).org).toBe(
      organizationId,
    );

    const existingToken = await invite(ownerB.email);
    await expectStatus(
      ownerB.client.post('/api/v1/invitations/accept', { token: existingToken }),
      200,
    );
    await expectStatus(
      ownerB.client.post('/api/v1/auth/active-organization', {
        organizationId: ownerB.organizationId,
      }),
      200,
    );

    // Anonymous login (also while a different user's cookie is present), then logout.
    await expectStatus(
      ownerB.client.post('/api/v1/auth/login', { email: ownerA.email, password: PASSWORD }),
      200,
    );
    expect(
      ((await expectStatus(ownerB.client.get('/api/v1/probe/tenant'), 200)).body as Probe).user,
    ).toBe(ownerA.userId);
    await expectStatus(ownerB.client.post('/api/v1/auth/logout'), 204);
    await expectStatus(ownerB.client.get('/api/v1/auth/session'), 401);

    expect(violations.slice(before)).toEqual([]);
    expect(await between()).toMatchObject({ org: '', user: '' });
  });
});
