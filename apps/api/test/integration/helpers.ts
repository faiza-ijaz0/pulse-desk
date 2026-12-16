import { randomUUID } from 'node:crypto';
import {
  createPrismaClient,
  dbContext,
  loadWorkspaceEnv,
  runWithDbContext,
  type Database,
  type Role,
} from '@pulsedesk/db';
import { assertSafeTestDatabase, runtimeTestDatabase } from '@pulsedesk/db/testing';
import request from 'supertest';
import { afterAll, expect } from 'vitest';
import { createApiRouter } from '../../src/api-router.ts';
import { createApp } from '../../src/app.ts';
import type { Clock } from '../../src/lib/clock.ts';
import { databaseIsolationOptions } from '../../src/lib/database-isolation.ts';
import { createLogger } from '../../src/lib/logger.ts';
import { hashPassword } from '../../src/modules/auth/password.ts';
import { WEB_ORIGIN, captureLogs, testEnv } from '../helpers.ts';

loadWorkspaceEnv();

/** Every user created by these suites has an address on this domain; cleanup keys off it. */
export const TEST_EMAIL_DOMAIN = 'int.pulsedesk.test';
export const PASSWORD = 'integration-test-password';

/**
 * The connection the application under test uses, after the same safety checks the reset
 * applies (these tests write to it): the restricted runtime role when
 * `TEST_RUNTIME_DATABASE_URL` is set (always in CI), otherwise the owner, as before Phase 3.
 */
export function testDatabaseUrl(): string {
  return runtimeTestDatabase(process.env)?.url ?? assertSafeTestDatabase(process.env).url;
}

/** The owner of the test database, for the few checks that need owner rights (e.g. TRUNCATE). */
export function testOwnerDatabaseUrl(): string {
  return assertSafeTestDatabase(process.env).url;
}

declare const appBrand: unique symbol;
declare const fixtureBrand: unique symbol;

/**
 * The application's client (Phase 3, M2.6 Stage B): the restricted runtime role (when
 * TEST_RUNTIME_DATABASE_URL is set), built from configuration exactly as server.ts builds it,
 * with DB_TENANT_CONTEXT=on and DB_CONTEXT_VIOLATIONS=enforce. Requests, services and
 * repositories run on it, each in the database context production gives it; a query in the
 * wrong context throws DbContextViolationError.
 */
export type AppDatabase = Database & { readonly [appBrand]: true };

/**
 * The owner of the test database, with no database context: the test's own fixtures,
 * assertions and cleanup, never application code. (The owner bypasses row-level security
 * that is not forced, so later stages can keep using it with the shadow policies applied.)
 */
export type FixtureDatabase = Database & { readonly [fixtureBrand]: true };

export function createAppTestDb(
  options: { maxConnections?: number; timeZone?: string } = {},
): AppDatabase {
  const logs = captureLogs();
  const logger = createLogger({ level: 'info', version: 'test', destination: logs.stream });
  const isolation = databaseIsolationOptions(
    testEnv({
      DATABASE_URL: testDatabaseUrl(),
      DB_TENANT_CONTEXT: 'on',
      DB_CONTEXT_VIOLATIONS: 'enforce',
    }),
    logger,
  );
  if (isolation.dbContext?.apply !== 'on' || isolation.dbContext.violations !== 'enforce') {
    throw new Error('The application test client must apply and enforce database contexts.');
  }
  const url = new URL(testDatabaseUrl());
  if (options.timeZone !== undefined)
    url.searchParams.set('options', `-c TimeZone=${options.timeZone}`);
  return createPrismaClient({
    connectionString: url.toString(),
    tenantGuard: true,
    ...(options.maxConnections !== undefined && { maxConnections: options.maxConnections }),
    ...isolation,
  }) as AppDatabase;
}

/** The fixture client: the owner, inert (no database context), tenant guard on. */
export function createFixtureTestDb(): FixtureDatabase {
  return createPrismaClient({
    connectionString: testOwnerDatabaseUrl(),
    tenantGuard: true,
  }) as FixtureDatabase;
}

/**
 * Runs direct service or repository calls in the context requireTenant gives a member's
 * request (the organization from the session, and the user).
 */
export function inTenantOf<T>(
  member: { organizationId: string; userId: string | null },
  work: () => Promise<T>,
): Promise<T> {
  return runWithDbContext(dbContext.tenant(member.organizationId, member.userId), work);
}

/**
 * `service` with each method run in the tenant context requireTenant gives a request: every
 * tenant service method takes the request's TenantContext as its first argument.
 */
export function asTenantService<S extends object>(service: S): S {
  return new Proxy(service, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const tenant = args[0] as { organizationId: string; userId: string };
        return inTenantOf(tenant, () =>
          (value as (...a: unknown[]) => Promise<unknown>).apply(target, args),
        );
      };
    },
  });
}

/** Runs direct calls in the context requireAuth gives a signed-in user's request. */
export function inUserContext<T>(userId: string, work: () => Promise<T>): Promise<T> {
  return runWithDbContext(dbContext.user(userId), work);
}

/**
 * Every line logged by the integration apps of this test file. Under enforcement a context
 * violation inside a request throws, and the error handler logs it as an unexpected error;
 * the check below fails the file if any such line was written, so a violation can't hide
 * behind a test that expects a 500.
 */
const appLogs: Record<string, unknown>[][] = [];
const VIOLATION = /DbContextViolationError|Database context violation|db_context_violation/;

export function loggedContextViolations(): Record<string, unknown>[] {
  return appLogs.flat().filter((line) => VIOLATION.test(JSON.stringify(line)));
}

afterAll(() => {
  expect(loggedContextViolations()).toEqual([]);
});

/**
 * The production composition (createApp + createApiRouter) against real PostgreSQL. The auth
 * and account rate limits are raised unless a test sets them, because every supertest request comes from
 * one IP; the dedicated rate-limit tests lower it again.
 */
export function buildIntegrationApp(
  db: AppDatabase,
  env: Record<string, string> = {},
  // One API instance's clock; the M9 gate tests run two "instances" with different clocks.
  clock: Clock = { now: () => new Date() },
) {
  const parsed = testEnv({
    DATABASE_URL: testDatabaseUrl(),
    RATE_LIMIT_AUTH_PER_15_MINUTES: '1000',
    RATE_LIMIT_ACCOUNT_PER_15_MINUTES: '1000',
    ...env,
  });
  const logs = captureLogs();
  appLogs.push(logs.lines);
  const logger = createLogger({ level: 'info', version: 'test', destination: logs.stream });
  const app = createApp({
    env: parsed,
    logger,
    clock,
    apiRouter: createApiRouter({ env: parsed, db, logger, clock }),
  });
  return { app, logs, env: parsed };
}

export function uniqueEmail(label: string): string {
  return `${label}-${randomUUID().slice(0, 8)}@${TEST_EMAIL_DOMAIN}`;
}

type App = ReturnType<typeof buildIntegrationApp>['app'];

/** A cookie-keeping client that sends the trusted Origin on every request, like the web app. */
export function browser(app: App) {
  const agent = request.agent(app);
  return {
    agent,
    get: (path: string) => agent.get(path).set('Origin', WEB_ORIGIN),
    post: (path: string, body?: object) => {
      const req = agent.post(path).set('Origin', WEB_ORIGIN);
      return body === undefined ? req : req.send(body);
    },
    patch: (path: string, body: object) => agent.patch(path).set('Origin', WEB_ORIGIN).send(body),
    put: (path: string) => agent.put(path).set('Origin', WEB_ORIGIN),
    delete: (path: string) => agent.delete(path).set('Origin', WEB_ORIGIN),
  };
}

export type Browser = ReturnType<typeof browser>;

export type RegisteredOwner = {
  client: Browser;
  email: string;
  userId: string;
  organizationId: string;
};

/** Registers through the real endpoint and returns a signed-in client. */
export async function registerOwner(app: App, label: string): Promise<RegisteredOwner> {
  const client = browser(app);
  const email = uniqueEmail(label);
  const res = await client
    .post('/api/v1/auth/register', {
      name: `Owner ${label}`,
      email,
      password: PASSWORD,
      organizationName: `Org ${label}`,
    })
    .expect(201);
  const body = res.body as { user: { id: string }; activeOrganization: { id: string } };
  return { client, email, userId: body.user.id, organizationId: body.activeOrganization.id };
}

let passwordHash: Promise<string> | undefined;

/** Creates a user directly in the database and adds them to an organization. */
export async function addMember(
  db: FixtureDatabase,
  organizationId: string,
  role: Role,
  label: string = role,
) {
  passwordHash ??= hashPassword(PASSWORD);
  const email = uniqueEmail(label.toLowerCase());
  const user = await db.user.create({
    data: { email, name: `Member ${label}`, passwordHash: await passwordHash },
  });
  await db.membership.create({ data: { organizationId, userId: user.id, role } });
  return { userId: user.id, email };
}

/** Signs in through the real endpoint and returns the client holding the session cookie. */
export async function signIn(app: App, email: string): Promise<Browser> {
  const client = browser(app);
  await client.post('/api/v1/auth/login', { email, password: PASSWORD }).expect(200);
  return client;
}

/** The raw value of the session cookie in a Set-Cookie response header. */
export function sessionCookieFrom(setCookie: string[] | string | undefined, name = 'pd_sid') {
  const header = [setCookie ?? []].flat().find((c) => c.startsWith(`${name}=`));
  if (!header) return undefined;
  return { header, value: header.slice(name.length + 1).split(';')[0] ?? '' };
}

/** Deletes every organization and user created by these suites. */
export async function cleanupTestData(db: FixtureDatabase): Promise<void> {
  const domain = { endsWith: `@${TEST_EMAIL_DOMAIN}` };
  await db.organization.deleteMany({
    where: { memberships: { some: { user: { email: domain } } } },
  });
  await db.user.deleteMany({ where: { email: domain } });
}
