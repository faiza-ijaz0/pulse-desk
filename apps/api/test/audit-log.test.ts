import { randomUUID } from 'node:crypto';
import {
  AUDIT_ACTIONS,
  auditEntrySchema,
  auditLogResponseSchema,
  decodeAuditLogCursor,
  problemDetailsSchema,
  type AuditAction,
  type AuditLogQuery,
  type Role,
} from '@pulsedesk/shared';
import { Router, type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { setTenant, type TenantContext } from '../src/http/auth-context.ts';
import { createAuditLogController } from '../src/modules/audit-log/audit-log.controller.ts';
import { lookupsFor, toEntry } from '../src/modules/audit-log/audit-log.mappers.ts';
import type {
  AuditLogRepository,
  AuditRow,
  LabelLookups,
  Labels,
} from '../src/modules/audit-log/audit-log.repository.ts';
import { auditLogRoutes } from '../src/modules/audit-log/audit-log.routes.ts';
import { createAuditLogService } from '../src/modules/audit-log/audit-log.service.ts';
import { WEB_ORIGIN, buildTestApp } from './helpers.ts';

const ORG_ID = randomUUID();
const ACTOR = randomUUID();
const MEMBER = randomUUID();
const OTHER = randomUUID();
const TEAM = randomUUID();
const TAG = randomUUID();
const CUSTOMER = randomUUID();
const POLICY = randomUUID();
const INVITATION = randomUUID();
const AT = new Date('2026-11-01T10:00:00.000Z');

function row(
  action: string,
  metadata: unknown,
  target: { type: string; id: string } | null = null,
  overrides: Partial<AuditRow> = {},
): AuditRow {
  return {
    id: randomUUID(),
    action,
    actorUserId: ACTOR,
    targetType: target?.type ?? null,
    targetId: target?.id ?? null,
    metadata: metadata as AuditRow['metadata'],
    requestId: 'req-1',
    createdAt: AT,
    ...overrides,
  };
}

const LABELS: Labels = {
  people: new Map([
    [ACTOR, { id: ACTOR, name: 'Maya Chen', email: 'maya@example.com' }],
    [MEMBER, { id: MEMBER, name: 'Jonah Reyes', email: 'jonah@example.com' }],
    [OTHER, { id: OTHER, name: 'Outside Person', email: 'outside@example.com' }],
  ]),
  teams: new Map([[TEAM, 'Billing']]),
  tags: new Map([[TAG, 'vip']]),
  customers: new Map([[CUSTOMER, 'Ada Lovelace']]),
  slaPolicies: new Map([[POLICY, 'Default']]),
  invitations: new Map([[INVITATION, 'invitee@example.com']]),
  organizationName: 'Brightwave Energy',
};

const targets = {
  org: { type: 'Organization', id: ORG_ID },
  member: { type: 'Membership', id: MEMBER },
  invitation: { type: 'Invitation', id: INVITATION },
  team: { type: 'Team', id: TEAM },
  tag: { type: 'Tag', id: TAG },
  customer: { type: 'Customer', id: CUSTOMER },
  policy: { type: 'SlaPolicy', id: POLICY },
};

/** Stored metadata exactly as each writer records it. */
const SAMPLES: Record<AuditAction, AuditRow> = {
  'organization.created': row('organization.created', {}, targets.org),
  'organization.updated': row(
    'organization.updated',
    { name: { from: 'Old', to: 'New' }, autoCloseEnabled: { from: false, to: true } },
    targets.org,
  ),
  'organization.ownership_transferred': row(
    'organization.ownership_transferred',
    {
      fromUserId: ACTOR,
      toUserId: MEMBER,
      newOwnerPreviousRole: 'AGENT',
      previousOwnerNewRole: 'ADMIN',
    },
    targets.member,
  ),
  'membership.role_changed': row(
    'membership.role_changed',
    { from: 'AGENT', to: 'ADMIN' },
    targets.member,
  ),
  'membership.removed': row('membership.removed', { role: 'AGENT' }, targets.member),
  'membership.left': row('membership.left', { role: 'ADMIN' }, targets.member),
  'invitation.created': row(
    'invitation.created',
    {
      email: 'invitee@example.com',
      role: 'AGENT',
      expiresAt: '2026-11-08T10:00:00.000Z',
      replacedInvitationId: randomUUID(),
    },
    targets.invitation,
  ),
  'invitation.revoked': row(
    'invitation.revoked',
    { email: 'invitee@example.com', role: 'AGENT', reason: 'inviter_left' },
    targets.invitation,
  ),
  'invitation.accepted': row(
    'invitation.accepted',
    { email: 'invitee@example.com', role: 'AGENT', newAccount: true },
    targets.invitation,
  ),
  'invitation.accept_refused': row(
    'invitation.accept_refused',
    { reason: 'email_mismatch' },
    targets.invitation,
    { actorUserId: OTHER },
  ),
  'team.created': row('team.created', { name: 'Billing' }, targets.team),
  'team.renamed': row('team.renamed', { name: { from: 'Bills', to: 'Billing' } }, targets.team),
  'team.deleted': row('team.deleted', { name: 'Billing', ticketCount: 4 }, targets.team),
  'team.member_added': row('team.member_added', { userId: MEMBER }, targets.team),
  'team.member_removed': row('team.member_removed', { userId: MEMBER }, targets.team),
  'tag.created': row('tag.created', { name: 'vip', color: 'amber' }, targets.tag),
  'tag.updated': row(
    'tag.updated',
    { name: { from: 'VIP', to: 'vip' }, color: { from: null, to: 'amber' } },
    targets.tag,
  ),
  'tag.deleted': row('tag.deleted', { name: 'vip', ticketCount: 2 }, targets.tag),
  'customer.updated': row(
    'customer.updated',
    { name: { from: null, to: 'Ada' }, email: { from: 'a@x.com', to: 'ada@x.com' } },
    targets.customer,
  ),
  'sla_policy.created': row(
    'sla_policy.created',
    {
      name: 'Default',
      targets: {
        LOW: { firstResponseMinutes: 480, resolutionMinutes: 2880 },
        NORMAL: { firstResponseMinutes: 240, resolutionMinutes: 1440 },
        HIGH: { firstResponseMinutes: 60, resolutionMinutes: 480 },
        URGENT: { firstResponseMinutes: 15, resolutionMinutes: 240 },
      },
    },
    targets.policy,
  ),
  'sla_policy.updated': row(
    'sla_policy.updated',
    { targets: { HIGH: { resolutionMinutes: { from: 480, to: 360 } } } },
    targets.policy,
  ),
};

describe('audit entry mapping: every recorded action', () => {
  it('has a sample for each of the 21 actions', () => {
    expect(Object.keys(SAMPLES).sort()).toEqual([...AUDIT_ACTIONS].sort());
  });

  it.each(AUDIT_ACTIONS)('maps %s to typed details in the strict contract', (action) => {
    const entry = toEntry(SAMPLES[action], LABELS);
    expect(auditEntrySchema.parse(entry)).toEqual(entry);
    expect(entry.details.type).toBe(action);
    expect(entry.category).not.toBeNull();
  });

  it('describes a few actions exactly as recorded, with current names labelled', () => {
    expect(toEntry(SAMPLES['membership.role_changed'], LABELS)).toEqual({
      id: SAMPLES['membership.role_changed'].id,
      action: 'membership.role_changed',
      category: 'members',
      createdAt: '2026-11-01T10:00:00.000Z',
      actor: { userId: ACTOR, currentName: 'Maya Chen', currentEmail: 'maya@example.com' },
      target: { type: 'Membership', id: MEMBER, label: 'Jonah Reyes' },
      details: { type: 'membership.role_changed', from: 'AGENT', to: 'ADMIN' },
      requestId: 'req-1',
    });
    expect(toEntry(SAMPLES['organization.ownership_transferred'], LABELS).details).toEqual({
      type: 'organization.ownership_transferred',
      previousOwner: { userId: ACTOR, currentName: 'Maya Chen', currentEmail: 'maya@example.com' },
      newOwner: { userId: MEMBER, currentName: 'Jonah Reyes', currentEmail: 'jonah@example.com' },
      newOwnerPreviousRole: 'AGENT',
      previousOwnerNewRole: 'ADMIN',
    });
    expect(toEntry(SAMPLES['invitation.created'], LABELS).details).toMatchObject({
      replacedEarlierInvitation: true,
    });
  });
});

describe('audit entry mapping: what is never exposed', () => {
  const SECRETS = ['203.0.113.7', 'hunter2', 'tok_secret', 'hash$argon2'];

  it('drops stored fields outside the allowlist, whatever they are called', () => {
    for (const action of AUDIT_ACTIONS) {
      const sample = SAMPLES[action];
      const polluted = row(
        action,
        {
          ...(sample.metadata as object),
          ipAddress: SECRETS[0],
          password: SECRETS[1],
          token: SECRETS[2],
          passwordHash: SECRETS[3],
        },
        sample.targetType ? { type: sample.targetType, id: sample.targetId ?? '' } : null,
        { actorUserId: sample.actorUserId },
      );
      const json = JSON.stringify(toEntry(polluted, LABELS));
      for (const secret of SECRETS) expect(json, action).not.toContain(secret);
      expect(json).not.toMatch(/ipAddress|password|token|metadata/i);
    }
  });

  it('ignores extra columns a row might carry (such as the stored IP address)', () => {
    const withIp = { ...SAMPLES['tag.created'], ipAddress: '203.0.113.7' } as AuditRow;
    const entry = toEntry(withIp, LABELS);
    expect(JSON.stringify(entry)).not.toContain('203.0.113.7');
    expect(auditEntrySchema.safeParse(entry).success).toBe(true);
  });

  it('never shows who attempted a refused invitation acceptance', () => {
    const entry = toEntry(SAMPLES['invitation.accept_refused'], LABELS);
    expect(entry.actor).toBeNull();
    expect(entry.details).toEqual({ type: 'invitation.accept_refused', reason: 'email_mismatch' });
    const json = JSON.stringify(entry);
    expect(json).not.toContain(OTHER);
    expect(json).not.toContain('Outside Person');
    expect(json).not.toContain('outside@example.com');
    // …and their account isn't even looked up.
    expect(lookupsFor([SAMPLES['invitation.accept_refused']]).userIds).not.toContain(OTHER);
  });

  it('lists unknown actions generically, without any stored data', () => {
    const entry = toEntry(
      // The sentinel has non-hex letters, so no random UUID in the entry can ever match it.
      row(
        'session.created',
        { tokenHash: 'stored-token-hash', ipAddress: '203.0.113.7' },
        targets.org,
      ),
      LABELS,
    );
    expect(entry).toMatchObject({
      action: 'session.created',
      category: null,
      details: { type: 'unknown' },
    });
    expect(JSON.stringify(entry)).not.toMatch(/tokenHash|stored-token-hash|203\.0\.113\.7/);
  });

  it('lists a known action with malformed metadata as unknown, never raw', () => {
    for (const metadata of [null, 'text', { from: 'GOD', to: 'ADMIN' }, { from: 'AGENT' }]) {
      const entry = toEntry(row('membership.role_changed', metadata, targets.member), LABELS);
      expect(entry.details, JSON.stringify(metadata)).toEqual({ type: 'unknown' });
      expect(entry.category).toBe('members');
    }
  });
});

describe('audit entry mapping: people and targets', () => {
  it('shows a deleted account as null, actor and member alike', () => {
    const gone = randomUUID();
    const entry = toEntry(
      row('team.member_added', { userId: gone }, targets.team, { actorUserId: gone }),
      LABELS,
    );
    expect(entry.actor).toBeNull();
    expect(entry.details).toEqual({ type: 'team.member_added', member: null });
  });

  it('labels targets by current name, then by the name recorded with the event', () => {
    expect(toEntry(SAMPLES['team.renamed'], LABELS).target?.label).toBe('Billing');
    const deletedTeam = row(
      'team.deleted',
      { name: 'Old team', ticketCount: 0 },
      { type: 'Team', id: randomUUID() },
    );
    expect(toEntry(deletedTeam, LABELS).target?.label).toBe('Old team');
    const goneCustomer = row('customer.updated', SAMPLES['customer.updated'].metadata, {
      type: 'Customer',
      id: randomUUID(),
    });
    expect(toEntry(goneCustomer, LABELS).target?.label).toBeNull();
    expect(toEntry(SAMPLES['organization.updated'], LABELS).target?.label).toBe(
      'Brightwave Energy',
    );
  });

  it('drops targets of unknown types or with malformed IDs', () => {
    expect(
      toEntry(row('tag.created', { name: 'x', color: null }, { type: 'Session', id: TAG }), LABELS)
        .target,
    ).toBeNull();
    expect(
      toEntry(
        row('tag.created', { name: 'x', color: null }, { type: 'Tag', id: 'not-an-id' }),
        LABELS,
      ).target,
    ).toBeNull();
  });

  it('collects each label once per kind for a whole page', () => {
    const page = [
      SAMPLES['membership.role_changed'],
      SAMPLES['team.member_added'],
      SAMPLES['team.member_removed'],
      SAMPLES['organization.ownership_transferred'],
      SAMPLES['tag.created'],
      SAMPLES['tag.deleted'],
      SAMPLES['customer.updated'],
      SAMPLES['sla_policy.updated'],
      SAMPLES['invitation.created'],
      SAMPLES['organization.updated'],
    ];
    const lookups = lookupsFor(page);
    expect(lookups.userIds.sort()).toEqual([ACTOR, MEMBER].sort());
    expect(lookups.teamIds).toEqual([TEAM]);
    expect(lookups.tagIds).toEqual([TAG]);
    expect(lookups.customerIds).toEqual([CUSTOMER]);
    expect(lookups.slaPolicyIds).toEqual([POLICY]);
    expect(lookups.invitationIds).toEqual([INVITATION]);
    expect(lookups.organization).toBe(true);
  });
});

/* ─── Service ───────────────────────────────────────────────────────────────── */

function fakeRepository(rows: AuditRow[]) {
  const calls = {
    list: [] as { organizationId: string; query: AuditLogQuery }[],
    labels: [] as LabelLookups[],
  };
  const repository: AuditLogRepository = {
    list: (organizationId, query) => {
      calls.list.push({ organizationId, query });
      return Promise.resolve(rows.slice(0, query.limit + 1));
    },
    labels: (_organizationId, lookups) => {
      calls.labels.push(lookups);
      return Promise.resolve(LABELS);
    },
  };
  return { repository, calls };
}

const tenant = (role: Role = 'OWNER'): TenantContext => ({
  organizationId: ORG_ID,
  userId: ACTOR,
  role,
  requestId: 'req-1',
});

describe('audit-log service', () => {
  it('reads the tenant’s organization and resolves labels in one batch per page', async () => {
    const rows = AUDIT_ACTIONS.map((action) => SAMPLES[action]);
    const { repository, calls } = fakeRepository(rows);
    const page = await createAuditLogService({ repository }).list(tenant(), { limit: 50 });
    expect(calls.list).toEqual([{ organizationId: ORG_ID, query: { limit: 50 } }]);
    expect(calls.labels).toHaveLength(1);
    expect(auditLogResponseSchema.parse(page).data).toHaveLength(21);
    expect(page.nextCursor).toBeNull();
  });

  it('returns at most `limit` entries and a cursor after the last one shown', async () => {
    const rows = [0, 1, 2].map((i) =>
      row('tag.created', { name: `t${i}`, color: null }, targets.tag, {
        createdAt: new Date(AT.getTime() - i * 1000),
      }),
    );
    const { repository } = fakeRepository(rows);
    const page = await createAuditLogService({ repository }).list(tenant(), { limit: 2 });
    expect(page.data).toHaveLength(2);
    expect(decodeAuditLogCursor(page.nextCursor ?? '')).toEqual({
      createdAt: rows[1]?.createdAt.toISOString(),
      id: rows[1]?.id,
    });
  });
});

/* ─── HTTP layer ────────────────────────────────────────────────────────────── */

function app(role: Role) {
  const { repository, calls } = fakeRepository([SAMPLES['membership.role_changed']]);
  const fakeTenant: RequestHandler = (req, _res, next) => {
    setTenant(req, tenant(role));
    next();
  };
  const router = Router();
  router.use(
    auditLogRoutes(createAuditLogController(createAuditLogService({ repository })), fakeTenant),
  );
  const built = buildTestApp({ apiRouter: router });
  return {
    get: (query = '') =>
      request(built.app).get(`/api/v1/audit-log${query}`).set('Origin', WEB_ORIGIN),
    calls,
  };
}

describe('GET /audit-log', () => {
  it.each(['OWNER', 'ADMIN'] as const)('answers a %s with the strict response', async (role) => {
    const { get } = app(role);
    const res = await get().expect(200);
    expect(auditLogResponseSchema.parse(res.body).data).toHaveLength(1);
    expect(JSON.stringify(res.body)).not.toMatch(/ipAddress|metadata/);
  });

  it('refuses agents (403) without reading anything', async () => {
    const { get, calls } = app('AGENT');
    const res = await get();
    expect(res.status).toBe(403);
    expect(problemDetailsSchema.parse(res.body).code).toBe('FORBIDDEN');
    expect(calls.list).toEqual([]);
  });

  it('never takes the organization from the query string (400)', async () => {
    const { get, calls } = app('OWNER');
    const res = await get(`?organizationId=${randomUUID()}`);
    expect(res.status).toBe(400);
    expect(problemDetailsSchema.parse(res.body).code).toBe('VALIDATION_FAILED');
    expect(calls.list).toEqual([]);
  });

  it('passes validated filters and uses the session’s organization', async () => {
    const { get, calls } = app('ADMIN');
    await get(`?category=members&actorUserId=${MEMBER}&from=2026-11-01T00:00:00Z&limit=10`).expect(
      200,
    );
    expect(calls.list).toEqual([
      {
        organizationId: ORG_ID,
        query: {
          category: 'members',
          actorUserId: MEMBER,
          from: '2026-11-01T00:00:00Z',
          limit: 10,
        },
      },
    ]);
  });

  it('refuses malformed filters and tampered cursors with field errors', async () => {
    const { get, calls } = app('OWNER');
    for (const query of [
      '?category=secrets',
      '?action=session.created',
      '?actorUserId=me',
      '?limit=500',
      '?cursor=abc',
      '?category=members&category=tags',
      '?from=2026-11-02T00:00:00Z&to=2026-11-01T00:00:00Z',
    ]) {
      const res = await get(query);
      expect(res.status, query).toBe(400);
      expect(problemDetailsSchema.parse(res.body).errors?.[0]?.path, query).toMatch(/^query\./);
    }
    expect(calls.list).toEqual([]);
  });
});
