import { describe, expect, it } from 'vitest';
import {
  AUDIT_ACTIONS,
  AUDIT_ACTIONS_BY_CATEGORY,
  AUDIT_CATEGORIES,
  auditEntrySchema,
  auditLogQuerySchema,
  auditLogResponseSchema,
  categoryOfAction,
  decodeAuditLogCursor,
  encodeAuditLogCursor,
} from './audit-log.ts';
import { encodeCursor } from './cursor.ts';

const ID = '6f1c2b7e-0000-4000-8000-000000000001';
const USER = '6f1c2b7e-0000-4000-8000-000000000002';

function issuePaths(result: { error?: { issues: { path: PropertyKey[] }[] } }) {
  return result.error?.issues.map((issue) => issue.path.join('.')) ?? [];
}

describe('audit actions', () => {
  it('lists every recorded action exactly once, each in one category', () => {
    expect(AUDIT_ACTIONS).toHaveLength(21);
    expect(new Set(AUDIT_ACTIONS).size).toBe(21);
    for (const action of AUDIT_ACTIONS) {
      expect(AUDIT_ACTIONS_BY_CATEGORY[categoryOfAction(action)]).toContain(action);
    }
    expect(AUDIT_CATEGORIES).toEqual([
      'organization',
      'members',
      'invitations',
      'teams',
      'tags',
      'customers',
      'sla',
    ]);
  });
});

describe('auditLogQuerySchema', () => {
  it('defaults to 50 entries and no filters', () => {
    expect(auditLogQuerySchema.parse({})).toEqual({ limit: 50 });
  });

  it('accepts every filter, with a decoded cursor', () => {
    const cursor = encodeAuditLogCursor({ createdAt: '2026-11-01T10:00:00.000Z', id: ID });
    expect(
      auditLogQuerySchema.parse({
        category: 'members',
        action: 'membership.role_changed',
        actorUserId: USER,
        from: '2026-11-01T00:00:00+05:00',
        to: '2026-11-08T00:00:00+05:00',
        limit: '100',
        cursor,
      }),
    ).toEqual({
      category: 'members',
      action: 'membership.role_changed',
      actorUserId: USER,
      from: '2026-11-01T00:00:00+05:00',
      to: '2026-11-08T00:00:00+05:00',
      limit: 100,
      cursor: { createdAt: '2026-11-01T10:00:00.000Z', id: ID },
    });
  });

  it('refuses any parameter that could name an organization, or anything else unknown', () => {
    for (const extra of [{ organizationId: ID }, { orgId: ID }, { sort: 'asc' }]) {
      const result = auditLogQuerySchema.safeParse(extra);
      expect(result.success, JSON.stringify(extra)).toBe(false);
      expect(result.error?.issues[0]?.code).toBe('unrecognized_keys');
    }
  });

  it('refuses repeated, malformed and out-of-range values', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ category: ['members', 'tags'] }, 'category'],
      [{ category: 'secrets' }, 'category'],
      [{ action: 'session.created' }, 'action'],
      [{ actorUserId: 'me' }, 'actorUserId'],
      [{ from: '2026-11-01' }, 'from'],
      [{ to: 'yesterday' }, 'to'],
      [{ limit: '0' }, 'limit'],
      [{ limit: '101' }, 'limit'],
      [{ limit: '1e2' }, 'limit'],
      [{ cursor: 'not-a-cursor' }, 'cursor'],
    ];
    for (const [query, path] of cases) {
      const result = auditLogQuerySchema.safeParse(query);
      expect(result.success, JSON.stringify(query)).toBe(false);
      expect(issuePaths(result), JSON.stringify(query)).toContain(path);
    }
  });

  it('requires the range to end after it starts, and the action to match the category', () => {
    const range = auditLogQuerySchema.safeParse({
      from: '2026-11-08T00:00:00Z',
      to: '2026-11-08T00:00:00Z',
    });
    expect(issuePaths(range)).toEqual(['to']);
    const mismatch = auditLogQuerySchema.safeParse({ category: 'tags', action: 'team.created' });
    expect(issuePaths(mismatch)).toEqual(['action']);
  });
});

describe('audit-log cursor', () => {
  it('round-trips, and rejects tampered or foreign payloads', () => {
    const cursor = { createdAt: '2026-11-01T10:00:00.123Z', id: ID };
    expect(decodeAuditLogCursor(encodeAuditLogCursor(cursor))).toEqual(cursor);
    expect(decodeAuditLogCursor('')).toBeNull();
    expect(decodeAuditLogCursor('x'.repeat(201))).toBeNull();
    // A well-formed cursor carrying anything extra (an organization, say) is refused.
    expect(decodeAuditLogCursor(encodeCursor({ t: cursor.createdAt, i: ID, o: ID }))).toBeNull();
    expect(decodeAuditLogCursor(encodeCursor({ t: 'soon', i: ID }))).toBeNull();
    expect(decodeAuditLogCursor(encodeCursor({ t: cursor.createdAt, i: 'x' }))).toBeNull();
  });
});

describe('audit entries', () => {
  const entry = {
    id: ID,
    action: 'membership.role_changed',
    category: 'members',
    createdAt: '2026-11-01T10:00:00.000Z',
    actor: { userId: USER, currentName: 'Maya Chen', currentEmail: 'maya@example.com' },
    target: { type: 'Membership', id: USER, label: 'Jonah Reyes' },
    details: { type: 'membership.role_changed', from: 'AGENT', to: 'ADMIN' },
    requestId: 'req-1',
  };

  it('accepts an entry as the API builds it', () => {
    expect(auditEntrySchema.parse(entry)).toEqual(entry);
  });

  it('refuses any extra field, including an IP address or raw metadata', () => {
    for (const extra of [{ ipAddress: '203.0.113.7' }, { metadata: {} }, { organizationId: ID }]) {
      expect(
        auditEntrySchema.safeParse({ ...entry, ...extra }).success,
        JSON.stringify(extra),
      ).toBe(false);
    }
    expect(
      auditEntrySchema.safeParse({ ...entry, details: { ...entry.details, raw: 'x' } }).success,
    ).toBe(false);
    expect(
      auditEntrySchema.safeParse({ ...entry, actor: { ...entry.actor, passwordHash: 'x' } })
        .success,
    ).toBe(false);
  });

  it('lets unknown actions carry nothing but their type', () => {
    const unknown = { ...entry, action: 'something.new', category: null };
    expect(auditEntrySchema.safeParse({ ...unknown, details: { type: 'unknown' } }).success).toBe(
      true,
    );
    expect(
      auditEntrySchema.safeParse({ ...unknown, details: { type: 'unknown', secret: 'x' } }).success,
    ).toBe(false);
  });

  it('gives a refused invitation acceptance no information about who tried', () => {
    const refused = {
      ...entry,
      action: 'invitation.accept_refused',
      category: 'invitations',
      actor: null,
    };
    expect(
      auditEntrySchema.safeParse({
        ...refused,
        details: { type: 'invitation.accept_refused', reason: 'email_mismatch' },
      }).success,
    ).toBe(true);
    expect(
      auditEntrySchema.safeParse({
        ...refused,
        details: { type: 'invitation.accept_refused', reason: 'email_mismatch', email: 'x@y.z' },
      }).success,
    ).toBe(false);
  });

  it('caps a page at 100 entries', () => {
    const page = { data: Array.from({ length: 101 }, () => entry), nextCursor: null };
    expect(auditLogResponseSchema.safeParse(page).success).toBe(false);
  });
});
