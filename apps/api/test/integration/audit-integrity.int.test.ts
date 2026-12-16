import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type AppDatabase,
  buildIntegrationApp,
  cleanupTestData,
  createAppTestDb,
  createFixtureTestDb,
  inTenantOf,
  type FixtureDatabase,
  PASSWORD,
  registerOwner,
  testDatabaseUrl,
  testOwnerDatabaseUrl,
} from './helpers.ts';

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

const APPEND_ONLY = /append-only|go only with their organization/;

async function auditEntry(organizationId: string, actorUserId: string | null) {
  return db.auditLog.create({
    data: {
      organizationId,
      actorUserId,
      action: 'tag.created',
      targetType: 'Tag',
      targetId: randomUUID(),
      metadata: { name: 'x', color: null },
    },
  });
}

function readEntry(id: string, organizationId: string) {
  return db.auditLog.findFirstOrThrow({ where: { id, organizationId } });
}

async function nameOf(organizationId: string) {
  return (await db.organization.findUniqueOrThrow({ where: { id: organizationId } })).name;
}

describe('the audit log is append-only', () => {
  it('refuses UPDATE of an entry, through Prisma and raw SQL', async () => {
    const org = await registerOwner(built.app, 'audit-update');
    const entry = await auditEntry(org.organizationId, org.userId);
    await expect(
      inTenantOf(org, () =>
        appDb.auditLog.updateMany({
          where: { id: entry.id, organizationId: org.organizationId },
          data: { action: 'tag.deleted' },
        }),
      ),
    ).rejects.toThrow(APPEND_ONLY);
    await expect(
      inTenantOf(
        org,
        () =>
          appDb.$executeRaw`UPDATE "AuditLog" SET "metadata" = '{}' WHERE "id" = ${entry.id}::uuid`,
      ),
    ).rejects.toThrow(APPEND_ONLY);
    // Clearing the actor by hand is an update too, unless every other column is unchanged:
    // this one also edits the IP, so it is refused.
    await expect(
      inTenantOf(org, () =>
        appDb.auditLog.updateMany({
          where: { id: entry.id, organizationId: org.organizationId },
          data: { actorUserId: null, ipAddress: '198.51.100.1' },
        }),
      ),
    ).rejects.toThrow(APPEND_ONLY);
    expect(await readEntry(entry.id, org.organizationId)).toEqual(entry);
  });

  it('refuses clearing the actor directly: only deleting the user may do that', async () => {
    const org = await registerOwner(built.app, 'audit-actor-direct');
    const entry = await auditEntry(org.organizationId, org.userId);
    await expect(
      inTenantOf(org, () =>
        appDb.auditLog.updateMany({
          where: { id: entry.id, organizationId: org.organizationId },
          data: { actorUserId: null },
        }),
      ),
    ).rejects.toThrow(APPEND_ONLY);
    await expect(
      inTenantOf(
        org,
        () =>
          appDb.$executeRaw`UPDATE "AuditLog" SET "actorUserId" = NULL WHERE "id" = ${entry.id}::uuid`,
      ),
    ).rejects.toThrow(APPEND_ONLY);
    expect(await readEntry(entry.id, org.organizationId)).toEqual(entry);
  });

  it('refuses DELETE of entries while their organization exists', async () => {
    const org = await registerOwner(built.app, 'audit-delete');
    const entry = await auditEntry(org.organizationId, org.userId);
    await expect(
      inTenantOf(org, () =>
        appDb.auditLog.deleteMany({ where: { id: entry.id, organizationId: org.organizationId } }),
      ),
    ).rejects.toThrow(APPEND_ONLY);
    await expect(
      inTenantOf(
        org,
        () => appDb.$executeRaw`DELETE FROM "AuditLog" WHERE "id" = ${entry.id}::uuid`,
      ),
    ).rejects.toThrow(APPEND_ONLY);
    await expect(
      inTenantOf(org, () =>
        appDb.auditLog.deleteMany({ where: { organizationId: org.organizationId } }),
      ),
    ).rejects.toThrow(APPEND_ONLY);
    expect(await readEntry(entry.id, org.organizationId)).toEqual(entry);
  });

  // TRUNCATE needs the TRUNCATE privilege, which only the owner holds: the trigger is the
  // last line for a privileged role, and the runtime role never gets that far.
  it('refuses TRUNCATE, even by the owner', async () => {
    const owner = createFixtureTestDb();
    try {
      await expect(owner.$executeRaw`TRUNCATE "AuditLog"`).rejects.toThrow(APPEND_ONLY);
      await expect(owner.$executeRaw`TRUNCATE "OrganizationDeletion"`).rejects.toThrow(APPEND_ONLY);
    } finally {
      await owner.$disconnect();
    }
  });

  it.skipIf(testDatabaseUrl() === testOwnerDatabaseUrl())(
    'denies TRUNCATE to the runtime role outright',
    async () => {
      // Raw SQL needs a context under enforcement: any organization's will do.
      const tenant = { organizationId: randomUUID(), userId: null };
      await expect(
        inTenantOf(tenant, () => appDb.$executeRaw`TRUNCATE "AuditLog"`),
      ).rejects.toThrow(/permission denied/);
      await expect(
        inTenantOf(tenant, () => appDb.$executeRaw`TRUNCATE "OrganizationDeletion"`),
      ).rejects.toThrow(/permission denied/);
    },
  );

  it('still lets the actor foreign key clear the actor when a user is deleted', async () => {
    const org = await registerOwner(built.app, 'audit-actor');
    const actor = await registerOwner(built.app, 'audit-actor-gone');
    const entry = await auditEntry(org.organizationId, actor.userId);
    // Deleting the account (with its own organization) runs ON DELETE SET NULL on the entry.
    await db.organization.delete({ where: { id: actor.organizationId } });
    await db.user.delete({ where: { id: actor.userId } });
    expect(await readEntry(entry.id, org.organizationId)).toEqual({ ...entry, actorUserId: null });
  });
});

describe('organization deletion with an append-only audit log', () => {
  it('cascades to the audit entries and writes one append-only tombstone', async () => {
    const org = await registerOwner(built.app, 'audit-tombstone');
    await auditEntry(org.organizationId, org.userId);
    expect(
      await db.auditLog.count({ where: { organizationId: org.organizationId } }),
    ).toBeGreaterThan(0);

    const res = await org.client
      .delete('/api/v1/organization')
      .send({ confirmationName: await nameOf(org.organizationId), currentPassword: PASSWORD })
      .expect(204);

    expect(await db.organization.count({ where: { id: org.organizationId } })).toBe(0);
    expect(await db.auditLog.count({ where: { organizationId: org.organizationId } })).toBe(0);
    const tombstones = await db.organizationDeletion.findMany({
      where: { organizationId: org.organizationId },
    });
    expect(tombstones).toHaveLength(1);
    const [tombstone] = tombstones;
    expect(tombstone).toMatchObject({
      deletedByUserId: org.userId,
      memberCount: 1,
      ticketCount: 0,
      customerCount: 0,
      requestId: res.headers['x-request-id'],
    });
    expect(tombstone?.slug).toMatch(/^org-audit-tombstone/);
    // No personal data beyond the actor's ID.
    expect(Object.keys(tombstone ?? {}).sort()).toEqual(
      [
        'customerCount',
        'deletedAt',
        'deletedByUserId',
        'id',
        'memberCount',
        'organizationId',
        'requestId',
        'slug',
        'ticketCount',
      ].sort(),
    );

    await expect(
      inTenantOf(org, () =>
        appDb.organizationDeletion.update({ where: { id: tombstone!.id }, data: { slug: 'x' } }),
      ),
    ).rejects.toThrow(APPEND_ONLY);
    await expect(
      inTenantOf(org, () => appDb.organizationDeletion.delete({ where: { id: tombstone!.id } })),
    ).rejects.toThrow(APPEND_ONLY);
  });

  it('writes no tombstone when the deletion is refused', async () => {
    const org = await registerOwner(built.app, 'audit-no-tombstone');
    await org.client
      .delete('/api/v1/organization')
      .send({ confirmationName: 'not the name', currentPassword: PASSWORD })
      .expect(400);
    expect(
      await db.organizationDeletion.count({ where: { organizationId: org.organizationId } }),
    ).toBe(0);
    expect(await db.organization.count({ where: { id: org.organizationId } })).toBe(1);
  });
});
