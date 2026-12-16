import { randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { TransactionClient } from '@pulsedesk/db';
import {
  accountSessionListResponseSchema,
  authSessionSchema,
  problemDetailsSchema,
  revokeOtherSessionsResponseSchema,
  type AccountSession,
} from '@pulsedesk/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WEB_ORIGIN, captureLogs } from '../helpers.ts';
import { createLogger } from '../../src/lib/logger.ts';
import { createAccountRepository } from '../../src/modules/account/account.repository.ts';
import { createAccountService } from '../../src/modules/account/account.service.ts';
import { hashPassword, verifyPassword } from '../../src/modules/auth/password.ts';
import {
  addMember,
  type AppDatabase,
  browser,
  type Browser,
  buildIntegrationApp,
  cleanupTestData,
  createAppTestDb,
  createFixtureTestDb,
  inUserContext,
  type FixtureDatabase,
  PASSWORD,
  type RegisteredOwner,
  registerOwner,
  sessionCookieFrom,
  signIn,
} from './helpers.ts';

const CHROME_WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

let db: FixtureDatabase;
let appDb: AppDatabase;
let built: ReturnType<typeof buildIntegrationApp>;

beforeAll(() => {
  db = createFixtureTestDb();
  appDb = createAppTestDb();
  built = buildIntegrationApp(appDb);
});

afterAll(async () => {
  await cleanupTestData(db);
  await db.$disconnect();
  await appDb.$disconnect();
});

function problemCode(res: request.Response): string {
  return problemDetailsSchema.parse(res.body).code;
}

async function listSessions(client: Browser): Promise<AccountSession[]> {
  const res = await client.get('/api/v1/account/sessions').expect(200);
  return accountSessionListResponseSchema.parse(res.body).data;
}

async function currentSessionId(client: Browser): Promise<string> {
  const current = (await listSessions(client)).filter((s) => s.current);
  expect(current).toHaveLength(1);
  return current[0]?.id ?? '';
}

/** A second (third, …) device of the same user, signed in through the real endpoint. */
async function anotherDevice(email: string, userAgent = CHROME_WINDOWS): Promise<Browser> {
  const client = browser(built.app);
  await client.agent
    .post('/api/v1/auth/login')
    .set('Origin', 'http://localhost:5173')
    .set('User-Agent', userAgent)
    .send({ email, password: 'integration-test-password' })
    .expect(200);
  return client;
}

async function isSignedIn(client: Browser): Promise<boolean> {
  const res = await client.get('/api/v1/auth/session');
  return res.status === 200;
}

/** Inserts an active session row directly (no cookie). */
async function insertSession(
  userId: string,
  overrides: { lastSeenAt?: Date; userAgent?: string | null; ipAddress?: string | null } = {},
) {
  return db.session.create({
    data: {
      userId,
      tokenHash: randomBytes(32).toString('hex'),
      expiresAt: new Date(Date.now() + 86_400_000),
      lastSeenAt: overrides.lastSeenAt ?? new Date(),
      userAgent: overrides.userAgent === undefined ? 'curl/8.4.0' : overrides.userAgent,
      ipAddress: overrides.ipAddress === undefined ? '198.51.100.20' : overrides.ipAddress,
    },
  });
}

/** Resolves once some connection to this database is waiting for a lock. */
async function someoneWaitsForALock(timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [row] = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if ((row?.n ?? 0) > 0) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('No connection started waiting for a lock');
}

/**
 * Runs `work` inside a transaction that stays open until `release()` is called, so a test
 * can hold a lock while it starts a competing request.
 */
function holdTransaction(work: (tx: TransactionClient) => Promise<void>) {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => (release = resolve));
  let ready: () => void = () => undefined;
  const holding = new Promise<void>((resolve) => (ready = resolve));
  const done = db.$transaction(
    async (tx) => {
      await work(tx);
      ready();
      await released;
    },
    { timeout: 30_000 },
  );
  return { holding, release, done };
}

/* ─── Profile ───────────────────────────────────────────────────────────────── */

describe('PATCH /account/profile', () => {
  let owner: RegisteredOwner;

  beforeAll(async () => {
    owner = await registerOwner(built.app, 'profile');
  });

  it('renames the signed-in user everywhere and returns the session shape', async () => {
    const res = await owner.client
      .patch('/api/v1/account/profile', { name: '  Renamed Owner  ' })
      .expect(200);
    const body = authSessionSchema.parse(res.body);
    expect(body.user).toMatchObject({ id: owner.userId, name: 'Renamed Owner' });
    expect(body.activeOrganization?.id).toBe(owner.organizationId);

    const stored = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    expect(stored.name).toBe('Renamed Owner');
    const session = await owner.client.get('/api/v1/auth/session').expect(200);
    expect(authSessionSchema.parse(session.body).user.name).toBe('Renamed Owner');
  });

  it('writes nothing when the name is unchanged', async () => {
    const before = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    await owner.client.patch('/api/v1/account/profile', { name: before.name }).expect(200);
    const after = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    expect(after.updatedAt).toEqual(before.updatedAt);
  });

  it('only ever changes the session’s own user, whatever the body says', async () => {
    const other = await addMember(db, owner.organizationId, 'AGENT', 'profile-other');
    const res = await owner.client.patch('/api/v1/account/profile', {
      name: 'Hijack',
      userId: other.userId,
    });
    expect(res.status).toBe(400);
    expect(problemCode(res)).toBe('VALIDATION_FAILED');
    const stored = await db.user.findUniqueOrThrow({ where: { id: other.userId } });
    expect(stored.name).not.toBe('Hijack');
  });

  it('answers 400 for malformed input and keeps the user signed in', async () => {
    for (const body of [{}, { name: '' }, { name: '  ' }, { name: 7 }, { name: 'x'.repeat(101) }]) {
      const res = await owner.client.patch('/api/v1/account/profile', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(problemCode(res)).toBe('VALIDATION_FAILED');
      expect(sessionCookieFrom(res.headers['set-cookie'])).toBeUndefined();
    }
    expect(await isSignedIn(owner.client)).toBe(true);
  });

  it('answers 401 without a session', async () => {
    const res = await browser(built.app).patch('/api/v1/account/profile', { name: 'Nobody' });
    expect(res.status).toBe(401);
    expect(problemCode(res)).toBe('UNAUTHENTICATED');
  });
});

/* ─── Session list ──────────────────────────────────────────────────────────── */

describe('GET /account/sessions', () => {
  it('lists the user’s active sessions with exactly one current, from each device’s view', async () => {
    const owner = await registerOwner(built.app, 'list');
    const laptop = await anotherDevice(owner.email);

    const fromOwner = await listSessions(owner.client);
    const fromLaptop = await listSessions(laptop);
    expect(fromOwner).toHaveLength(2);
    expect(fromOwner.map((s) => s.id).sort()).toEqual(fromLaptop.map((s) => s.id).sort());
    const ownerCurrent = fromOwner.find((s) => s.current)?.id;
    const laptopCurrent = fromLaptop.find((s) => s.current)?.id;
    expect(ownerCurrent).toBeDefined();
    expect(laptopCurrent).toBeDefined();
    expect(ownerCurrent).not.toBe(laptopCurrent);

    const laptopEntry = fromOwner.find((s) => s.id === laptopCurrent);
    expect(laptopEntry?.userAgent).toBe('Chrome on Windows');
    // D7: the address is shown.
    expect(laptopEntry?.ipAddress).not.toBeNull();
    expect(isIP(laptopEntry?.ipAddress ?? '')).not.toBe(0);
  });

  it('never exposes tokens, hashes or other stored fields', async () => {
    const owner = await registerOwner(built.app, 'leak');
    const login = await browser(built.app)
      .post('/api/v1/auth/login', { email: owner.email, password: 'integration-test-password' })
      .expect(200);
    const token = sessionCookieFrom(login.headers['set-cookie'])?.value ?? '';
    expect(token).not.toBe('');
    const res = await owner.client.get('/api/v1/account/sessions').expect(200);
    const stored = await db.session.findMany({ where: { userId: owner.userId } });
    const text = JSON.stringify(res.body);
    for (const session of stored) expect(text).not.toContain(session.tokenHash);
    expect(text).not.toContain(token);
    expect(text).not.toMatch(/tokenHash|passwordHash|userId|activeOrganizationId|revokedAt/);
    // Strict: an extra key would fail here.
    accountSessionListResponseSchema.parse(res.body);
  });

  it('shows an unknown browser and address as null', async () => {
    const owner = await registerOwner(built.app, 'nulls');
    const row = await insertSession(owner.userId, { userAgent: null, ipAddress: null });
    const entry = (await listSessions(owner.client)).find((s) => s.id === row.id);
    expect(entry).toMatchObject({ current: false, userAgent: null, ipAddress: null });
  });

  it('leaves out revoked, expired and idle sessions, and other users’ sessions', async () => {
    const owner = await registerOwner(built.app, 'filter');
    const stranger = await registerOwner(built.app, 'filter-stranger');
    const revoked = await insertSession(owner.userId);
    await db.session.update({ where: { id: revoked.id }, data: { revokedAt: new Date() } });
    const expired = await insertSession(owner.userId);
    await db.session.update({
      where: { id: expired.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const idle = await db.session.create({
      data: {
        userId: owner.userId,
        tokenHash: randomBytes(32).toString('hex'),
        expiresAt: new Date(Date.now() + 86_400_000),
        createdAt: new Date(Date.now() - 2 * built.env.SESSION_IDLE_TIMEOUT_MINUTES * 60_000),
        lastSeenAt: new Date(Date.now() - built.env.SESSION_IDLE_TIMEOUT_MINUTES * 60_000 - 60_000),
      },
    });
    const strangers = await listSessions(stranger.client);

    const ids = (await listSessions(owner.client)).map((s) => s.id);
    expect(ids).toHaveLength(1);
    for (const hidden of [revoked.id, expired.id, idle.id, ...strangers.map((s) => s.id)]) {
      expect(ids).not.toContain(hidden);
    }
  });

  it('caps the list at 50 and always includes the current session', async () => {
    const owner = await registerOwner(built.app, 'cap');
    const currentId = await currentSessionId(owner.client);
    // Make the current session the least recently active one (but recent enough that this
    // request doesn't touch it), then add 60 more recent sessions.
    await db.session.update({
      where: { id: currentId },
      data: { lastSeenAt: new Date(Date.now() - 30_000) },
    });
    const now = Date.now();
    await db.session.createMany({
      data: Array.from({ length: 60 }, (_, i) => ({
        userId: owner.userId,
        tokenHash: randomBytes(32).toString('hex'),
        expiresAt: new Date(now + 86_400_000),
        lastSeenAt: new Date(now - i),
        userAgent: null,
        ipAddress: null,
      })),
    });

    const sessions = await listSessions(owner.client);
    expect(sessions).toHaveLength(50);
    expect(sessions.filter((s) => s.current).map((s) => s.id)).toEqual([currentId]);
    expect(new Set(sessions.map((s) => s.id)).size).toBe(50);
  });

  it('answers 401 without a session', async () => {
    const res = await browser(built.app).get('/api/v1/account/sessions');
    expect(res.status).toBe(401);
    expect(problemCode(res)).toBe('UNAUTHENTICATED');
  });
});

/* ─── Revoking one session ──────────────────────────────────────────────────── */

describe('DELETE /account/sessions/:sessionId', () => {
  it('signs the other device out; the current one stays signed in', async () => {
    const owner = await registerOwner(built.app, 'revoke-one');
    const phone = await anotherDevice(owner.email);
    const phoneId = await currentSessionId(phone);

    await owner.client.delete(`/api/v1/account/sessions/${phoneId}`).expect(204);

    const phoneRes = await phone.get('/api/v1/auth/session');
    expect(phoneRes.status).toBe(401);
    expect(sessionCookieFrom(phoneRes.headers['set-cookie'])?.value).toBe('');
    expect(await isSignedIn(owner.client)).toBe(true);
    const stored = await db.session.findUniqueOrThrow({ where: { id: phoneId } });
    expect(stored.revokedAt).not.toBeNull();

    // Again: still 204, nothing changes.
    await owner.client.delete(`/api/v1/account/sessions/${phoneId}`).expect(204);
    const again = await db.session.findUniqueOrThrow({ where: { id: phoneId } });
    expect(again.revokedAt).toEqual(stored.revokedAt);
  });

  it('answers 404 for another user’s session, exactly like an unknown one, and leaves it alone', async () => {
    const owner = await registerOwner(built.app, 'cross-a');
    const victim = await registerOwner(built.app, 'cross-b');
    const victimSessionId = await currentSessionId(victim.client);

    const theirs = await owner.client.delete(`/api/v1/account/sessions/${victimSessionId}`);
    const unknown = await owner.client.delete(`/api/v1/account/sessions/${randomUUID()}`);
    expect(theirs.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(problemDetailsSchema.parse(theirs.body).detail).toBe(
      problemDetailsSchema.parse(unknown.body).detail,
    );

    expect(await isSignedIn(victim.client)).toBe(true);
    const stored = await db.session.findUniqueOrThrow({ where: { id: victimSessionId } });
    expect(stored.revokedAt).toBeNull();
    // A colleague in the same organization is no different.
    const colleague = await addMember(db, owner.organizationId, 'ADMIN', 'cross-colleague');
    const colleagueClient = await signIn(built.app, colleague.email);
    const colleagueSessionId = await currentSessionId(colleagueClient);
    expect(
      (await owner.client.delete(`/api/v1/account/sessions/${colleagueSessionId}`)).status,
    ).toBe(404);
    expect(await isSignedIn(colleagueClient)).toBe(true);
  });

  it('refuses the current session with 409 and stays signed in', async () => {
    const owner = await registerOwner(built.app, 'revoke-current');
    const currentId = await currentSessionId(owner.client);
    const res = await owner.client.delete(`/api/v1/account/sessions/${currentId}`);
    expect(res.status).toBe(409);
    expect(problemCode(res)).toBe('CONFLICT');
    expect(await isSignedIn(owner.client)).toBe(true);
  });

  it('answers 400 for a malformed ID and 401 without a session', async () => {
    const owner = await registerOwner(built.app, 'revoke-bad');
    const bad = await owner.client.delete('/api/v1/account/sessions/not-a-uuid');
    expect(bad.status).toBe(400);
    expect(problemCode(bad)).toBe('VALIDATION_FAILED');
    expect(await isSignedIn(owner.client)).toBe(true);

    const anon = await browser(built.app).delete(`/api/v1/account/sessions/${randomUUID()}`);
    expect(anon.status).toBe(401);
  });
});

/* ─── Revoking every other session ──────────────────────────────────────────── */

describe('POST /account/sessions/revoke-others', () => {
  it('ends every other session of the user and keeps the current one', async () => {
    const owner = await registerOwner(built.app, 'revoke-all');
    const laptop = await anotherDevice(owner.email);
    const phone = await anotherDevice(owner.email);
    const stranger = await registerOwner(built.app, 'revoke-all-stranger');
    const currentId = await currentSessionId(owner.client);

    const res = await owner.client.post('/api/v1/account/sessions/revoke-others').expect(200);
    expect(revokeOtherSessionsResponseSchema.parse(res.body)).toEqual({ revokedCount: 2 });

    expect(await isSignedIn(owner.client)).toBe(true);
    expect(await isSignedIn(laptop)).toBe(false);
    expect(await isSignedIn(phone)).toBe(false);
    expect(await isSignedIn(stranger.client)).toBe(true);
    expect((await listSessions(owner.client)).map((s) => s.id)).toEqual([currentId]);

    const again = await owner.client.post('/api/v1/account/sessions/revoke-others').expect(200);
    expect(again.body).toEqual({ revokedCount: 0 });
  });

  it('logs a structured security event without secrets', async () => {
    const owner = await registerOwner(built.app, 'revoke-log');
    await anotherDevice(owner.email);
    await owner.client.post('/api/v1/account/sessions/revoke-others').expect(200);
    const event = built.logs.lines.find(
      (l) => l.event === 'account.other_sessions_revoked' && l.userId === owner.userId,
    );
    expect(event).toMatchObject({ revokedCount: 1, level: 'info' });
    expect(typeof event?.requestId).toBe('string');
    const hashes = (await db.session.findMany({ where: { userId: owner.userId } })).map(
      (s) => s.tokenHash,
    );
    const text = built.logs.text();
    for (const hash of hashes) expect(text).not.toContain(hash);
  });

  it('answers 401 without a session', async () => {
    const res = await browser(built.app).post('/api/v1/account/sessions/revoke-others');
    expect(res.status).toBe(401);
  });
});

/* ─── Races ─────────────────────────────────────────────────────────────────── */

describe('session-management races', () => {
  it('two devices ending each other’s sessions at once: exactly one stays signed in', async () => {
    const owner = await registerOwner(built.app, 'race-mutual');
    const laptop = await anotherDevice(owner.email);
    const ownerId = await currentSessionId(owner.client);
    const laptopId = await currentSessionId(laptop);

    const [a, b] = await Promise.all([
      owner.client.delete(`/api/v1/account/sessions/${laptopId}`),
      laptop.delete(`/api/v1/account/sessions/${ownerId}`),
    ]);
    expect([a.status, b.status].sort()).toEqual([204, 401]);
    const signedIn = [await isSignedIn(owner.client), await isSignedIn(laptop)];
    expect(signedIn.filter(Boolean)).toHaveLength(1);
  });

  it('two devices both ending "all other sessions" at once: exactly one survives', async () => {
    const owner = await registerOwner(built.app, 'race-all');
    const laptop = await anotherDevice(owner.email);
    const phone = await anotherDevice(owner.email);

    const results = await Promise.all([
      owner.client.post('/api/v1/account/sessions/revoke-others'),
      laptop.post('/api/v1/account/sessions/revoke-others'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    const winner = results.find((r) => r.status === 200);
    expect(winner?.body).toEqual({ revokedCount: 2 });
    const signedIn = [
      await isSignedIn(owner.client),
      await isSignedIn(laptop),
      await isSignedIn(phone),
    ];
    expect(signedIn.filter(Boolean)).toHaveLength(1);
    expect(signedIn[2]).toBe(false);
  });

  it('a session being created while others are ended is ended too, not left behind', async () => {
    const owner = await registerOwner(built.app, 'race-create');
    // A sign-in in progress: its session row is inserted but not yet committed.
    let insertedId = '';
    const signInInFlight = holdTransaction(async (tx) => {
      const row = await tx.session.create({
        data: {
          userId: owner.userId,
          tokenHash: randomBytes(32).toString('hex'),
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      insertedId = row.id;
    });
    await signInInFlight.holding;

    const revoke = owner.client.post('/api/v1/account/sessions/revoke-others').then((r) => r);
    await someoneWaitsForALock();
    signInInFlight.release();
    await signInInFlight.done;

    const res = await revoke;
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ revokedCount: 1 });
    const stored = await db.session.findUniqueOrThrow({ where: { id: insertedId } });
    expect(stored.revokedAt).not.toBeNull();
  });

  it('switching organization while the session is being ended does not resurrect it', async () => {
    const owner = await registerOwner(built.app, 'race-rotate');
    const second = await registerOwner(built.app, 'race-rotate-second');
    await db.membership.create({
      data: { organizationId: second.organizationId, userId: owner.userId, role: 'AGENT' },
    });
    const laptop = await anotherDevice(owner.email);
    const laptopId = await currentSessionId(laptop);

    // An "end other sessions" in progress on another device: User row locked, laptop's
    // session revoked, not yet committed. The rotation must wait and then find it ended.
    const revoking = holdTransaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${owner.userId}::uuid FOR UPDATE`;
      await tx.session.update({ where: { id: laptopId }, data: { revokedAt: new Date() } });
    });
    await revoking.holding;

    const switching = laptop
      .post('/api/v1/auth/active-organization', { organizationId: second.organizationId })
      .then((r) => r);
    await someoneWaitsForALock();
    revoking.release();
    await revoking.done;

    const res = await switching;
    expect(res.status).toBe(401);
    expect(await isSignedIn(laptop)).toBe(false);
    const active = await db.session.count({
      where: {
        userId: owner.userId,
        revokedAt: null,
        id: { not: await currentSessionId(owner.client) },
      },
    });
    expect(active).toBe(0);
  });

  it('activity on a revoked session neither keeps it alive nor touches it', async () => {
    const owner = await registerOwner(built.app, 'race-activity');
    const phone = await anotherDevice(owner.email);
    const phoneId = await currentSessionId(phone);
    // Make the phone's next request one that would record activity.
    const stale = new Date(Date.now() - 5 * 60_000);
    await db.session.update({ where: { id: phoneId }, data: { lastSeenAt: stale } });

    const [revoke, ...activity] = await Promise.all([
      owner.client.delete(`/api/v1/account/sessions/${phoneId}`),
      ...Array.from({ length: 5 }, () => phone.get('/api/v1/auth/session')),
    ]);
    expect(revoke.status).toBe(204);
    for (const res of activity) expect([200, 401]).toContain(res.status);
    // Whatever the interleaving, the phone is signed out afterwards and stays revoked.
    expect(await isSignedIn(phone)).toBe(false);
    const stored = await db.session.findUniqueOrThrow({ where: { id: phoneId } });
    expect(stored.revokedAt).not.toBeNull();
    // Later requests on the revoked cookie record no activity.
    await db.session.update({ where: { id: phoneId }, data: { lastSeenAt: stale } });
    expect(await isSignedIn(phone)).toBe(false);
    const after = await db.session.findUniqueOrThrow({ where: { id: phoneId } });
    expect(after.lastSeenAt).toEqual(stale);
    expect(after.revokedAt).toEqual(stored.revokedAt);
  });
});

/* ─── Rate limits ───────────────────────────────────────────────────────────── */

describe('account rate limits', () => {
  it('limit account writes per user and per IP with 429 problems', async () => {
    const limited = buildIntegrationApp(appDb, { RATE_LIMIT_ACCOUNT_PER_15_MINUTES: '2' });
    const owner = await registerOwner(limited.app, 'limited');
    await owner.client.patch('/api/v1/account/profile', { name: 'One' }).expect(200);
    await owner.client.post('/api/v1/account/sessions/revoke-others').expect(200);
    const blocked = await owner.client.patch('/api/v1/account/profile', { name: 'Three' });
    expect(blocked.status).toBe(429);
    expect(problemCode(blocked)).toBe('RATE_LIMITED');
    // Reading the list is not limited by this budget, and the user stays signed in.
    await owner.client.get('/api/v1/account/sessions').expect(200);
    const stored = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    expect(stored.name).toBe('One');
  });
});

/* ─── Password change ───────────────────────────────────────────────────────── */

const NEW_PASSWORD = 'a fresh integration passphrase';

/** Signs in with a raw request and returns the session token the response set. */
async function signInToken(app: typeof built.app, email: string, password = PASSWORD) {
  const res = await request(app)
    .post('/api/v1/auth/login')
    .set('Origin', WEB_ORIGIN)
    .send({ email, password })
    .expect(200);
  const token = sessionCookieFrom(res.headers['set-cookie'])?.value;
  if (!token) throw new Error('no session cookie');
  return token;
}

/** A request carrying exactly this session token. */
function withToken(app: typeof built.app, token: string) {
  const cookie = `pd_sid=${token}`;
  return {
    get: (path: string) => request(app).get(path).set('Origin', WEB_ORIGIN).set('Cookie', cookie),
    post: (path: string, body?: object) => {
      const req = request(app).post(path).set('Origin', WEB_ORIGIN).set('Cookie', cookie);
      return body === undefined ? req : req.send(body);
    },
  };
}

const changeBody = { currentPassword: PASSWORD, newPassword: NEW_PASSWORD };

/** The ID of the session behind a token, as the session list reports it. */
async function tokenSessionId(token: string): Promise<string> {
  const res = await withToken(built.app, token).get('/api/v1/account/sessions').expect(200);
  const current = accountSessionListResponseSchema.parse(res.body).data.find((s) => s.current);
  if (!current) throw new Error('no current session');
  return current.id;
}

describe('POST /account/password', () => {
  it('changes the password, signs out every other session and rotates this one', async () => {
    const owner = await registerOwner(built.app, 'pw-change');
    const oldToken = await signInToken(built.app, owner.email);
    const laptop = await anotherDevice(owner.email);
    const oldSessionId = await tokenSessionId(oldToken);
    const before = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });

    const res = await withToken(built.app, oldToken)
      .post('/api/v1/account/password', changeBody)
      .expect(200);
    const body = authSessionSchema.parse(res.body);
    expect(body.user.id).toBe(owner.userId);
    expect(body.activeOrganization?.id).toBe(owner.organizationId);
    const newToken = sessionCookieFrom(res.headers['set-cookie'])?.value ?? '';
    expect(newToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newToken).not.toBe(oldToken);
    expect(String(res.headers['set-cookie'])).toMatch(/HttpOnly/);

    // The old token no longer authenticates; the new one does, as the only "current".
    const old = await withToken(built.app, oldToken).get('/api/v1/auth/session');
    expect(old.status).toBe(401);
    await withToken(built.app, newToken).get('/api/v1/auth/session').expect(200);
    const list = accountSessionListResponseSchema.parse(
      (await withToken(built.app, newToken).get('/api/v1/account/sessions').expect(200)).body,
    ).data;
    expect(list.map((s) => s.id)).not.toContain(oldSessionId);
    expect(list.filter((s) => s.current)).toHaveLength(1);

    // The rotated session keeps the old one's absolute expiry and organization.
    const oldRow = await db.session.findUniqueOrThrow({ where: { id: oldSessionId } });
    const newId = list.find((s) => s.current)?.id ?? '';
    const newRow = await db.session.findUniqueOrThrow({ where: { id: newId } });
    expect(oldRow.revokedAt).not.toBeNull();
    expect(newRow.expiresAt).toEqual(oldRow.expiresAt);
    expect(newRow.activeOrganizationId).toBe(oldRow.activeOrganizationId);
    expect(newRow.tokenHash).not.toBe(oldRow.tokenHash);

    // Stored hash: a new Argon2id hash that verifies the new password only.
    const after = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    expect(after.passwordHash).not.toBe(before.passwordHash);
    expect(after.passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(after.passwordHash, NEW_PASSWORD)).toBe(true);
    expect(await verifyPassword(after.passwordHash, PASSWORD)).toBe(false);

    // Sign-in follows the new password.
    const oldLogin = await browser(built.app).post('/api/v1/auth/login', {
      email: owner.email,
      password: PASSWORD,
    });
    expect(oldLogin.status).toBe(401);
    await signInToken(built.app, owner.email, NEW_PASSWORD);

    // Every other session of the account was signed out by the change.
    expect(await isSignedIn(laptop)).toBe(false);
    expect(await db.session.count({ where: { userId: owner.userId, revokedAt: null } })).toBe(2); // the rotated session and the sign-in with the new password just above
  });

  it('ends idle and other-device sessions too, but never another user’s', async () => {
    const owner = await registerOwner(built.app, 'pw-others');
    const stranger = await registerOwner(built.app, 'pw-stranger');
    const token = await signInToken(built.app, owner.email);
    const phone = await signInToken(built.app, owner.email);
    const idle = await insertSession(owner.userId, {
      lastSeenAt: new Date(Date.now() - 30 * 24 * 3600_000),
    });
    const strangerToken = await signInToken(built.app, stranger.email);

    await withToken(built.app, token).post('/api/v1/account/password', changeBody).expect(200);

    expect((await withToken(built.app, phone).get('/api/v1/auth/session')).status).toBe(401);
    const idleRow = await db.session.findUniqueOrThrow({ where: { id: idle.id } });
    expect(idleRow.revokedAt).not.toBeNull();
    await withToken(built.app, strangerToken).get('/api/v1/auth/session').expect(200);
  });

  it('keeps every secret out of the response and the logs', async () => {
    const owner = await registerOwner(built.app, 'pw-secrets');
    const token = await signInToken(built.app, owner.email);
    const res = await withToken(built.app, token)
      .post('/api/v1/account/password', changeBody)
      .expect(200);
    const newToken = sessionCookieFrom(res.headers['set-cookie'])?.value ?? 'missing';
    const user = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    const hashes = (await db.session.findMany({ where: { userId: owner.userId } })).map(
      (s) => s.tokenHash,
    );
    const body = JSON.stringify(res.body);
    const logs = built.logs.text();
    for (const secret of [PASSWORD, NEW_PASSWORD, user.passwordHash, token, newToken, ...hashes]) {
      expect(body).not.toContain(secret);
      expect(logs).not.toContain(secret);
    }
    expect(
      built.logs.lines.find(
        (l) => l.event === 'account.password_changed' && l.userId === owner.userId,
      ),
    ).toMatchObject({ sessionRotated: true });
  });

  it('refuses a wrong current password (400), changing nothing and staying signed in', async () => {
    const owner = await registerOwner(built.app, 'pw-wrong');
    const token = await signInToken(built.app, owner.email);
    const before = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    const res = await withToken(built.app, token).post('/api/v1/account/password', {
      currentPassword: 'definitely not it',
      newPassword: NEW_PASSWORD,
    });
    expect(res.status).toBe(400);
    expect(problemDetailsSchema.parse(res.body).errors).toEqual([
      { path: 'body.currentPassword', message: 'Incorrect password' },
    ]);
    expect(sessionCookieFrom(res.headers['set-cookie'])).toBeUndefined();
    const after = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    expect(after.passwordHash).toBe(before.passwordHash);
    await withToken(built.app, token).get('/api/v1/auth/session').expect(200);
  });

  it('refuses invalid or unchanged new passwords (400) and stays signed in', async () => {
    const owner = await registerOwner(built.app, 'pw-invalid');
    const token = await signInToken(built.app, owner.email);
    const before = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    for (const body of [
      { currentPassword: PASSWORD, newPassword: 'short' },
      { currentPassword: PASSWORD, newPassword: PASSWORD },
      { currentPassword: PASSWORD, newPassword: owner.email },
      { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, userId: randomUUID() },
      {},
    ]) {
      const res = await withToken(built.app, token).post('/api/v1/account/password', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(problemDetailsSchema.parse(res.body).code).toBe('VALIDATION_FAILED');
    }
    const after = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    expect(after.passwordHash).toBe(before.passwordHash);
    await withToken(built.app, token).get('/api/v1/auth/session').expect(200);
  });

  it('answers 401 without a session, or with a revoked or expired one', async () => {
    const anon = await browser(built.app).post('/api/v1/account/password', changeBody);
    expect(anon.status).toBe(401);

    const owner = await registerOwner(built.app, 'pw-ended');
    const before = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    const revokedToken = await signInToken(built.app, owner.email);
    await withToken(built.app, revokedToken).post('/api/v1/auth/logout').expect(204);
    const revoked = await withToken(built.app, revokedToken).post(
      '/api/v1/account/password',
      changeBody,
    );
    expect(revoked.status).toBe(401);

    const expiredToken = await signInToken(built.app, owner.email);
    await db.session.updateMany({
      where: { userId: owner.userId, revokedAt: null },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expired = await withToken(built.app, expiredToken).post(
      '/api/v1/account/password',
      changeBody,
    );
    expect(expired.status).toBe(401);

    const after = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    expect(after.passwordHash).toBe(before.passwordHash);
  });
});

describe('password change races and atomicity', () => {
  it('a session revoked while its password change waits for the lock cannot complete it', async () => {
    const owner = await registerOwner(built.app, 'pw-race-revoke');
    const token = await signInToken(built.app, owner.email);
    const sessionId = await tokenSessionId(token);
    const before = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    const sessionsBefore = await db.session.count({ where: { userId: owner.userId } });

    // Another device is ending this session: User row locked, session revoked, uncommitted.
    const revoking = holdTransaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${owner.userId}::uuid FOR UPDATE`;
      await tx.session.update({ where: { id: sessionId }, data: { revokedAt: new Date() } });
    });
    await revoking.holding;
    const changing = withToken(built.app, token)
      .post('/api/v1/account/password', changeBody)
      .then((r) => r);
    await someoneWaitsForALock();
    revoking.release();
    await revoking.done;

    const res = await changing;
    expect(res.status).toBe(401);
    expect(sessionCookieFrom(res.headers['set-cookie'])?.value ?? '').toBe('');
    const after = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    expect(after.passwordHash).toBe(before.passwordHash);
    // No replacement session was created, and the revoked one stays revoked.
    expect(await db.session.count({ where: { userId: owner.userId } })).toBe(sessionsBefore);
    const row = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(row.revokedAt).not.toBeNull();
  });

  it('two sessions changing the password at once: exactly one wins', async () => {
    const owner = await registerOwner(built.app, 'pw-race-two');
    const a = await signInToken(built.app, owner.email);
    const b = await signInToken(built.app, owner.email);
    const [ra, rb] = await Promise.all([
      withToken(built.app, a).post('/api/v1/account/password', {
        currentPassword: PASSWORD,
        newPassword: 'winner passphrase A',
      }),
      withToken(built.app, b).post('/api/v1/account/password', {
        currentPassword: PASSWORD,
        newPassword: 'winner passphrase B',
      }),
    ]);
    // The winner's change signs the loser's session out, so the loser finds its own
    // session ended (401) instead of overwriting the password.
    expect([ra.status, rb.status].sort()).toEqual([200, 401]);
    const winner = ra.status === 200 ? 'winner passphrase A' : 'winner passphrase B';
    const loser = ra.status === 200 ? 'winner passphrase B' : 'winner passphrase A';
    const stored = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    expect(await verifyPassword(stored.passwordHash, winner)).toBe(true);
    expect(await verifyPassword(stored.passwordHash, loser)).toBe(false);
    const loserToken = ra.status === 200 ? b : a;
    expect((await withToken(built.app, loserToken).get('/api/v1/auth/session')).status).toBe(401);
  });

  it('a password change racing "end other sessions" leaves a consistent result', async () => {
    const owner = await registerOwner(built.app, 'pw-race-others');
    const phone = await signInToken(built.app, owner.email);
    const laptop = await signInToken(built.app, owner.email);
    const [changed, revoked] = await Promise.all([
      withToken(built.app, phone).post('/api/v1/account/password', changeBody),
      withToken(built.app, laptop).post('/api/v1/account/sessions/revoke-others'),
    ]);
    // Both end the other device's session, so whichever commits first wins and the other
    // finds its own session ended.
    expect([changed.status, revoked.status].sort()).toEqual([200, 401]);
    const stored = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    expect(await db.session.count({ where: { userId: owner.userId, revokedAt: null } })).toBe(1);
    // The password matches what the phone was told, and only the winner is signed in.
    const expected = changed.status === 200 ? NEW_PASSWORD : PASSWORD;
    expect(await verifyPassword(stored.passwordHash, expected)).toBe(true);
    if (revoked.status === 200) {
      await withToken(built.app, laptop).get('/api/v1/auth/session').expect(200);
    }
  });

  it('a sign-in with the old password that loses the race to a change gets no session', async () => {
    const owner = await registerOwner(built.app, 'pw-race-login');
    const newHash = await hashPassword(NEW_PASSWORD);
    // Stands in for a password change holding the User row: it writes the new hash and
    // keeps its lock while the sign-in (already past password verification) waits.
    const change = holdTransaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${owner.userId}::uuid FOR UPDATE`;
      await tx.user.update({ where: { id: owner.userId }, data: { passwordHash: newHash } });
    });
    await change.holding;
    const before = await db.session.count({ where: { userId: owner.userId } });
    const login = request(built.app)
      .post('/api/v1/auth/login')
      .set('Origin', WEB_ORIGIN)
      .send({ email: owner.email, password: PASSWORD })
      .then((res) => res);
    await someoneWaitsForALock();
    change.release();
    await change.done;

    const res = await login;
    expect(res.status).toBe(401);
    expect(problemCode(res)).toBe('INVALID_CREDENTIALS');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await db.session.count({ where: { userId: owner.userId } })).toBe(before);
  });

  it('a sign-in that wins the race gets a session that the change then signs out', async () => {
    const owner = await registerOwner(built.app, 'pw-race-login-first');
    const early = await signInToken(built.app, owner.email);
    const actor = await signInToken(built.app, owner.email);
    await withToken(built.app, actor).post('/api/v1/account/password', changeBody).expect(200);
    expect((await withToken(built.app, early).get('/api/v1/auth/session')).status).toBe(401);
  });

  it('rolls the password back if creating the replacement session fails', async () => {
    const owner = await registerOwner(built.app, 'pw-atomic');
    const token = await signInToken(built.app, owner.email);
    const sessionId = await tokenSessionId(token);
    const session = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
    const sessionsBefore = await db.session.count({ where: { userId: owner.userId } });
    const user = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });

    // The real repository on a client whose transactions fail at the session insert, after
    // the password update and the revocation already ran inside the same transaction.
    const bind = <T extends object>(target: T, override: (key: PropertyKey) => unknown) =>
      new Proxy(target, {
        get(t, key) {
          const replaced = override(key);
          if (replaced !== undefined) return replaced;
          const value: unknown = Reflect.get(t, key, t);
          return typeof value === 'function'
            ? (value as (...a: unknown[]) => unknown).bind(t)
            : value;
        },
      });
    const failing = bind(appDb, (key) =>
      key === '$transaction'
        ? (fn: (tx: TransactionClient) => Promise<unknown>) =>
            appDb.$transaction((tx) =>
              fn(
                bind(tx, (txKey) =>
                  txKey === 'session'
                    ? bind(tx.session, (op) =>
                        op === 'create'
                          ? () => Promise.reject(new Error('simulated insert failure'))
                          : undefined,
                      )
                    : undefined,
                ),
              ),
            )
        : undefined,
    );
    const service = createAccountService({
      repository: createAccountRepository(failing),
      auth: { getSession: () => Promise.reject(new Error('not reached')) },
      clock: { now: () => new Date() },
      logger: createLogger({ level: 'silent', version: 'test', destination: captureLogs().stream }),
      config: {
        idleTimeoutMinutes: built.env.SESSION_IDLE_TIMEOUT_MINUTES,
        sessionSecret: built.env.SESSION_SECRET,
      },
    });
    // In the user context requireAuth gives the /account routes.
    await expect(
      inUserContext(user.id, () =>
        service.changePassword(
          {
            sessionId,
            user: { id: user.id, name: user.name, email: user.email },
            activeOrganizationId: session.activeOrganizationId,
            expiresAt: session.expiresAt,
          },
          changeBody,
          { requestId: 'atomicity-test', ipAddress: undefined, userAgent: undefined },
        ),
      ),
    ).rejects.toThrow('simulated insert failure');

    const after = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    expect(after.passwordHash).toBe(user.passwordHash);
    const stillThere = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(stillThere.revokedAt).toBeNull();
    // Nor was a replacement session left behind.
    expect(await db.session.count({ where: { userId: owner.userId } })).toBe(sessionsBefore);
    // The original session still works and the old password still signs in.
    await withToken(built.app, token).get('/api/v1/auth/session').expect(200);
    await signInToken(built.app, owner.email);
  });
});

describe('password change rate limits', () => {
  it('limit failed attempts per user and IP at the sign-in budget', async () => {
    const limited = buildIntegrationApp(appDb, { RATE_LIMIT_AUTH_PER_15_MINUTES: '2' });
    const owner = await registerOwner(limited.app, 'pw-limited');
    const wrong = { currentPassword: 'wrong guess number', newPassword: NEW_PASSWORD };
    await owner.client.post('/api/v1/account/password', wrong).expect(400);
    await owner.client.post('/api/v1/account/password', wrong).expect(400);
    const blocked = await owner.client.post('/api/v1/account/password', changeBody);
    expect(blocked.status).toBe(429);
    expect(problemDetailsSchema.parse(blocked.body).code).toBe('RATE_LIMITED');
    const stored = await db.user.findUniqueOrThrow({ where: { id: owner.userId } });
    expect(await verifyPassword(stored.passwordHash, PASSWORD)).toBe(true);
    expect(await isSignedIn(owner.client)).toBe(true);
  });

  it('apply the account write budget to every attempt', async () => {
    const limited = buildIntegrationApp(appDb, { RATE_LIMIT_ACCOUNT_PER_15_MINUTES: '1' });
    const owner = await registerOwner(limited.app, 'pw-writes');
    await owner.client.post('/api/v1/account/password', {}).expect(400);
    const blocked = await owner.client.post('/api/v1/account/password', changeBody);
    expect(blocked.status).toBe(429);
  });
});
