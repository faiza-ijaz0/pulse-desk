import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSessionCleanupRepository } from '../../src/modules/session-cleanup/session-cleanup.repository.ts';
import { createSessionCleanupService } from '../../src/modules/session-cleanup/session-cleanup.service.ts';
import {
  type AppDatabase,
  browser,
  buildIntegrationApp,
  cleanupTestData,
  createAppTestDb,
  createFixtureTestDb,
  type FixtureDatabase,
  registerOwner,
} from './helpers.ts';

const DAY = 86_400_000;
const IDLE_MINUTES = 720;
const RETENTION_DAYS = 30;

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

function cleanupService(now: Date, batchSize = 100, maxBatches = 10) {
  return createSessionCleanupService({
    repository: createSessionCleanupRepository(appDb),
    clock: { now: () => now },
    retentionDays: RETENTION_DAYS,
    idleTimeoutMinutes: IDLE_MINUTES,
    batchSize,
    maxBatches,
  });
}

const ago = (now: Date, ms: number) => new Date(now.getTime() - ms);

async function session(
  userId: string,
  fields: { createdAt?: Date; lastSeenAt: Date; expiresAt: Date; revokedAt?: Date | null },
) {
  return db.session.create({
    data: {
      userId,
      tokenHash: randomBytes(32).toString('hex'),
      createdAt: fields.createdAt ?? fields.lastSeenAt,
      lastSeenAt: fields.lastSeenAt,
      expiresAt: fields.expiresAt,
      revokedAt: fields.revokedAt ?? null,
    },
  });
}

describe('session cleanup', () => {
  it('deletes only sessions ended for longer than the retention period', async () => {
    const owner = await registerOwner(built.app, 'cleanup');
    const now = new Date();
    const future = new Date(now.getTime() + 5 * DAY);
    const retention = RETENTION_DAYS * DAY;

    const keep = {
      active: await session(owner.userId, { lastSeenAt: ago(now, 60_000), expiresAt: future }),
      revokedRecently: await session(owner.userId, {
        lastSeenAt: ago(now, 2 * DAY),
        expiresAt: future,
        revokedAt: ago(now, retention - DAY),
      }),
      expiredRecently: await session(owner.userId, {
        lastSeenAt: ago(now, 20 * DAY),
        expiresAt: ago(now, retention - DAY),
      }),
      idleRecently: await session(owner.userId, {
        lastSeenAt: ago(now, retention - DAY),
        expiresAt: future,
      }),
    };
    const drop = {
      revokedLongAgo: await session(owner.userId, {
        lastSeenAt: ago(now, retention + 2 * DAY),
        expiresAt: future,
        revokedAt: ago(now, retention + DAY),
      }),
      expiredLongAgo: await session(owner.userId, {
        lastSeenAt: ago(now, retention + 5 * DAY),
        expiresAt: ago(now, retention + DAY),
      }),
      idleLongAgo: await session(owner.userId, {
        lastSeenAt: ago(now, retention + IDLE_MINUTES * 60_000 + DAY),
        expiresAt: future,
      }),
    };

    const result = await cleanupService(now).cleanup({ shouldStop: () => false });
    expect(result.deleted).toBeGreaterThanOrEqual(3);

    const left = new Set(
      (await db.session.findMany({ where: { userId: owner.userId }, select: { id: true } })).map(
        (s) => s.id,
      ),
    );
    for (const [name, row] of Object.entries(keep)) expect(left.has(row.id), name).toBe(true);
    for (const [name, row] of Object.entries(drop)) expect(left.has(row.id), name).toBe(false);
  });

  it('never deletes a session that still signs the user in, even at the boundary', async () => {
    const owner = await registerOwner(built.app, 'cleanup-live');
    const client = browser(built.app);
    await client.agent
      .post('/api/v1/auth/login')
      .set('Origin', 'http://localhost:5173')
      .send({ email: owner.email, password: 'integration-test-password' })
      .expect(200);
    // A session in use is never ended, so no cleanup run may remove it.
    await cleanupService(new Date()).cleanup({ shouldStop: () => false });
    await client.get('/api/v1/auth/session').expect(200);
  });

  it('works in bounded batches and leaves the remainder for the next run', async () => {
    const owner = await registerOwner(built.app, 'cleanup-batches');
    const now = new Date();
    const old = { lastSeenAt: ago(now, 60 * DAY), expiresAt: ago(now, 45 * DAY) };
    // Clear anything already due so the counts below are exact.
    await cleanupService(now, 1000, 100).cleanup({ shouldStop: () => false });
    for (let i = 0; i < 7; i++) await session(owner.userId, old);

    const first = await cleanupService(now, 2, 2).cleanup({ shouldStop: () => false });
    expect(first).toMatchObject({ deleted: 4, batches: 2, truncated: true });
    const second = await cleanupService(now, 2, 2).cleanup({ shouldStop: () => false });
    expect(second).toMatchObject({ deleted: 3, batches: 2, truncated: false });
    expect(
      await db.session.count({ where: { userId: owner.userId, expiresAt: { lt: now } } }),
    ).toBe(0);
  });

  it('skips a session row locked by a concurrent request instead of waiting', async () => {
    const owner = await registerOwner(built.app, 'cleanup-locked');
    const now = new Date();
    const due = await session(owner.userId, {
      lastSeenAt: ago(now, 60 * DAY),
      expiresAt: ago(now, 45 * DAY),
    });
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    const holder = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "Session" WHERE "id" = ${due.id}::uuid FOR UPDATE`;
        locked();
        await released;
      },
      { timeout: 30_000 },
    );
    await holding;
    await cleanupService(now).cleanup({ shouldStop: () => false });
    expect(await db.session.count({ where: { id: due.id } })).toBe(1);
    release();
    await holder;
    await cleanupService(now).cleanup({ shouldStop: () => false });
    expect(await db.session.count({ where: { id: due.id } })).toBe(0);
  });
});
