import { randomUUID } from 'node:crypto';
import {
  auditLogResponseSchema,
  encodeAuditLogCursor,
  problemDetailsSchema,
  type AuditEntry,
} from '@pulsedesk/shared';
import supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addMember,
  type AppDatabase,
  type Browser,
  buildIntegrationApp,
  cleanupTestData,
  createAppTestDb,
  createFixtureTestDb,
  type FixtureDatabase,
  type RegisteredOwner,
  registerOwner,
  signIn,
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

async function readLog(client: Browser, query = ''): Promise<AuditEntry[]> {
  const res = await client.get(`/api/v1/audit-log${query}`).expect(200);
  return auditLogResponseSchema.parse(res.body).data;
}

/** Every entry, following cursors page by page. */
async function readAll(client: Browser, query = '', limit = 2): Promise<AuditEntry[]> {
  const entries: AuditEntry[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page++) {
    const params = new URLSearchParams(query);
    params.set('limit', String(limit));
    if (cursor) params.set('cursor', cursor);
    const res = await client.get(`/api/v1/audit-log?${params.toString()}`).expect(200);
    const body = auditLogResponseSchema.parse(res.body);
    entries.push(...body.data);
    cursor = body.nextCursor;
    if (!cursor) return entries;
  }
  throw new Error('too many pages');
}

/** An organization with some history made through the real API. */
async function withHistory(label: string) {
  const org = await registerOwner(built.app, label);
  await org.client.patch('/api/v1/organization', { name: `${label} renamed` }).expect(200);
  const team = await org.client.post('/api/v1/teams', { name: `Team ${label}` }).expect(201);
  const teamId = (team.body as { id: string }).id;
  const tag = await org.client.post('/api/v1/tags', { name: `tag-${label}` }).expect(201);
  const tagId = (tag.body as { id: string }).id;
  await org.client.delete(`/api/v1/tags/${tagId}`).expect(204);
  const agent = await addMember(db, org.organizationId, 'AGENT', `${label}-agent`);
  await org.client.patch(`/api/v1/members/${agent.userId}`, { role: 'ADMIN' }).expect(200);
  return { org, teamId, tagId, agent };
}

describe('GET /audit-log', () => {
  it('lists the organization’s history newest first, strictly shaped, without IP addresses', async () => {
    const { org, agent } = await withHistory('audit-list');
    const entries = await readLog(org.client);
    // Every event, whatever their timing.
    expect(entries.map((e) => e.action).sort()).toEqual(
      [
        'membership.role_changed',
        'tag.deleted',
        'tag.created',
        'team.created',
        'organization.updated',
        'organization.created',
      ].sort(),
    );
    // In exactly the order the endpoint defines (createdAt, then id, both descending), checked
    // against the database itself, so two events stored in the same millisecond can't make
    // this depend on timing.
    const expected = await db.auditLog.findMany({
      where: { organizationId: org.organizationId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true },
    });
    expect(entries.map((e) => e.id)).toEqual(expected.map((r) => r.id));
    const roleChange = entries.find((e) => e.action === 'membership.role_changed');
    expect(roleChange).toMatchObject({
      category: 'members',
      actor: { userId: org.userId, currentEmail: org.email },
      target: { type: 'Membership', id: agent.userId, label: 'Member audit-list-agent' },
      details: { type: 'membership.role_changed', from: 'AGENT', to: 'ADMIN' },
    });
    // IP addresses are stored, but never part of the response.
    const stored = await db.auditLog.findMany({
      where: { organizationId: org.organizationId },
      select: { ipAddress: true },
    });
    const ips = stored.map((r) => r.ipAddress).filter((ip): ip is string => ip !== null);
    expect(ips.length).toBeGreaterThan(0);
    const json = JSON.stringify(entries);
    for (const ip of ips) expect(json).not.toContain(ip);
    expect(json).not.toMatch(/ipAddress|metadata|tokenHash|passwordHash/);
  });

  it('labels deleted targets with their recorded name and people with their current name', async () => {
    const { org, tagId } = await withHistory('audit-labels');
    const deleted = (await readLog(org.client, '?action=tag.deleted'))[0];
    expect(deleted?.target).toEqual({ type: 'Tag', id: tagId, label: 'tag-audit-labels' });

    await org.client.patch('/api/v1/account/profile', { name: 'Renamed Owner' }).expect(200);
    const created = (await readLog(org.client, '?action=organization.created'))[0];
    expect(created?.actor?.currentName).toBe('Renamed Owner');
  });

  it('is for owners and admins: agents 403, signed out 401', async () => {
    const { org } = await withHistory('audit-roles');
    const admin = await addMember(db, org.organizationId, 'ADMIN', 'audit-roles-admin');
    const agent = await addMember(db, org.organizationId, 'AGENT', 'audit-roles-agent');
    expect((await readLog(await signIn(built.app, admin.email))).length).toBeGreaterThan(0);
    const agentRes = await (await signIn(built.app, agent.email)).get('/api/v1/audit-log');
    expect(agentRes.status).toBe(403);
    const anonymous = await supertest(built.app)
      .get('/api/v1/audit-log')
      .set('Origin', 'http://localhost:5173');
    expect(anonymous.status).toBe(401);
  });
});

describe('audit-log tenant isolation', () => {
  it('never shows another organization’s entries, whatever the filters or cursor', async () => {
    const mine = await withHistory('audit-iso-a');
    const theirs = await withHistory('audit-iso-b');
    const all = await readAll(mine.org.client, '', 3);
    const theirIds = new Set(
      (
        await db.auditLog.findMany({
          where: { organizationId: theirs.org.organizationId },
          select: { id: true },
        })
      ).map((r) => r.id),
    );
    expect(all.length).toBeGreaterThan(0);
    expect(all.some((e) => theirIds.has(e.id))).toBe(false);

    // Their owner as the actor filter: nothing (their actions aren't in my organization).
    expect(await readLog(mine.org.client, `?actorUserId=${theirs.org.userId}`)).toEqual([]);

    // A cursor built from their newest entry still only pages through my organization.
    const theirNewest = await db.auditLog.findFirstOrThrow({
      where: { organizationId: theirs.org.organizationId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const cursor = encodeAuditLogCursor({
      createdAt: new Date(theirNewest.createdAt.getTime() + 60_000).toISOString(),
      id: theirNewest.id,
    });
    const viaCursor = await readLog(mine.org.client, `?cursor=${cursor}`);
    expect(viaCursor.some((e) => theirIds.has(e.id))).toBe(false);

    // And the organization can't be named in the query at all.
    const named = await mine.org.client.get(
      `/api/v1/audit-log?organizationId=${theirs.org.organizationId}`,
    );
    expect(named.status).toBe(400);
  });
});

describe('audit-log filters and paging', () => {
  async function orgWithRows(label: string, createdAt: Date[]) {
    const org = await registerOwner(built.app, label);
    // Add rows with chosen times (and ties). The log is append-only, so registration's own
    // entries stay; the tests below read only these rows (category=tags, or October dates).
    for (const at of createdAt) {
      await db.auditLog.create({
        data: {
          organizationId: org.organizationId,
          actorUserId: org.userId,
          action: 'tag.created',
          targetType: 'Tag',
          targetId: randomUUID(),
          metadata: { name: 'x', color: null },
          ipAddress: '203.0.113.99',
          createdAt: at,
        },
      });
    }
    return org;
  }

  it('pages through rows with identical timestamps without skipping or repeating any', async () => {
    const at = new Date('2026-10-01T12:00:00.000Z');
    const org = await orgWithRows(
      'audit-ties',
      Array.from({ length: 7 }, () => at),
    );
    const all = await readAll(org.client, '?category=tags', 2);
    const expected = await db.auditLog.findMany({
      where: { organizationId: org.organizationId, action: 'tag.created' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true },
    });
    expect(all.map((e) => e.id)).toEqual(expected.map((r) => r.id));
    expect(new Set(all.map((e) => e.id)).size).toBe(7);
  });

  it('filters by date range: from inclusive, to exclusive', async () => {
    const times = [
      '2026-10-01T00:00:00.000Z',
      '2026-10-02T00:00:00.000Z',
      '2026-10-03T00:00:00.000Z',
    ];
    const org = await orgWithRows(
      'audit-range',
      times.map((t) => new Date(t)),
    );
    const inRange = await readLog(
      org.client,
      `?from=${encodeURIComponent('2026-10-02T00:00:00Z')}&to=${encodeURIComponent('2026-10-03T00:00:00Z')}`,
    );
    expect(inRange.map((e) => e.createdAt)).toEqual(['2026-10-02T00:00:00.000Z']);
  });

  it('filters by category, action and actor', async () => {
    const { org, agent } = await withHistory('audit-filters');
    const teams = await readLog(org.client, '?category=teams');
    expect(teams.map((e) => e.action)).toEqual(['team.created']);
    const tags = await readLog(org.client, '?category=tags&action=tag.deleted');
    expect(tags.map((e) => e.action)).toEqual(['tag.deleted']);
    expect(await readLog(org.client, `?actorUserId=${agent.userId}`)).toEqual([]);
    const mine = await readLog(org.client, `?actorUserId=${org.userId}`);
    expect(mine.every((e) => e.actor?.userId === org.userId)).toBe(true);
  });

  it('refuses malformed queries with 400 field errors', async () => {
    const org = await registerOwner(built.app, 'audit-bad-query');
    for (const query of [
      '?limit=0',
      '?category=nope',
      '?cursor=zzz',
      '?category=tags&action=team.created',
    ]) {
      const res = await org.client.get(`/api/v1/audit-log${query}`);
      expect(res.status, query).toBe(400);
      expect(problemDetailsSchema.parse(res.body).code).toBe('VALIDATION_FAILED');
    }
  });
});

describe('audit-log privacy', () => {
  it('never shows who attempted a refused invitation acceptance', async () => {
    const org: RegisteredOwner = await registerOwner(built.app, 'audit-refused');
    const outsider = await registerOwner(built.app, 'audit-refused-outsider');
    const invitation = await org.client
      .post('/api/v1/invitations', { email: 'someone-else@example.com', role: 'AGENT' })
      .expect(201);
    const { token } = invitation.body as { token: string };
    // The outsider (a different email) tries the link and is refused.
    const refused = await outsider.client.post('/api/v1/invitations/accept', { token });
    expect(refused.status).toBe(403);

    const entry = (await readLog(org.client, '?action=invitation.accept_refused'))[0];
    expect(entry).toMatchObject({
      actor: null,
      details: { type: 'invitation.accept_refused', reason: 'email_mismatch' },
      target: { type: 'Invitation', label: 'someone-else@example.com' },
    });
    const json = JSON.stringify(entry);
    expect(json).not.toContain(outsider.userId);
    expect(json).not.toContain(outsider.email);
  });

  it('shows an unknown or malformed stored entry generically, without its data', async () => {
    const org = await registerOwner(built.app, 'audit-unknown');
    await db.auditLog.create({
      data: {
        organizationId: org.organizationId,
        actorUserId: org.userId,
        action: 'something.future',
        metadata: { secret: 'do-not-show' },
      },
    });
    await db.auditLog.create({
      data: {
        organizationId: org.organizationId,
        actorUserId: org.userId,
        action: 'membership.role_changed',
        metadata: { from: 'SUPERUSER', to: 'ADMIN', secret: 'do-not-show' },
      },
    });
    const entries = await readLog(org.client);
    const future = entries.find((e) => e.action === 'something.future');
    const malformed = entries.find((e) => e.action === 'membership.role_changed');
    expect(future).toMatchObject({ category: null, details: { type: 'unknown' } });
    expect(malformed).toMatchObject({ category: 'members', details: { type: 'unknown' } });
    expect(JSON.stringify(entries)).not.toContain('do-not-show');
  });
});
