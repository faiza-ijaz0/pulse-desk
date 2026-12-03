import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_SESSION_LIST_LIMIT,
  accountSessionListResponseSchema,
  accountSessionParamsSchema,
  accountSessionSchema,
  changePasswordRequestSchema,
  revokeOtherSessionsResponseSchema,
  updateProfileRequestSchema,
} from './account.ts';

const ORG_ID = '6f1c2b7e-0000-4000-8000-000000000001';
const USER_ID = '6f1c2b7e-0000-4000-8000-000000000002';
const SESSION_ID = '6f1c2b7e-0000-4000-8000-000000000003';

/** The paths of a failed parse's issues, e.g. `['newPassword']` or `[]` (the object). */
function issuePaths(result: { error?: { issues: { path: PropertyKey[] }[] } }) {
  return result.error?.issues.map((issue) => issue.path.join('.')) ?? [];
}

describe('updateProfileRequestSchema', () => {
  it('accepts a name and trims it', () => {
    expect(updateProfileRequestSchema.parse({ name: '  Ada Lovelace ' })).toEqual({
      name: 'Ada Lovelace',
    });
  });

  it('accepts 1 to 100 characters after trimming', () => {
    expect(updateProfileRequestSchema.safeParse({ name: 'A' }).success).toBe(true);
    expect(updateProfileRequestSchema.safeParse({ name: 'a'.repeat(100) }).success).toBe(true);
    expect(updateProfileRequestSchema.safeParse({ name: ` ${'a'.repeat(100)} ` }).success).toBe(
      true,
    );
    expect(updateProfileRequestSchema.safeParse({ name: 'a'.repeat(101) }).success).toBe(false);
  });

  it('rejects an empty or blank name with the field message', () => {
    for (const name of ['', '   ']) {
      const result = updateProfileRequestSchema.safeParse({ name });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]).toMatchObject({ path: ['name'], message: 'Enter your name' });
    }
  });

  it('rejects a missing or non-string name', () => {
    for (const body of [{}, { name: null }, { name: 42 }, { name: ['Ada'] }]) {
      expect(updateProfileRequestSchema.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });

  it('rejects any field that could pick whose profile changes', () => {
    for (const extra of [
      { userId: USER_ID },
      { id: USER_ID },
      { organizationId: ORG_ID },
      { email: 'someone@example.com' },
    ]) {
      const result = updateProfileRequestSchema.safeParse({ name: 'Ada', ...extra });
      expect(result.success, JSON.stringify(extra)).toBe(false);
      expect(result.error?.issues[0]?.code).toBe('unrecognized_keys');
    }
  });

  it('rejects a body that isn’t an object', () => {
    for (const body of [null, 'Ada', ['Ada'], undefined]) {
      expect(updateProfileRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('changePasswordRequestSchema', () => {
  const valid = { currentPassword: 'old password 123', newPassword: 'a brand new passphrase' };

  it('accepts a valid change and keeps both passwords exactly as typed', () => {
    const spaced = { currentPassword: '  old pass  ', newPassword: '  new passphrase  ' };
    expect(changePasswordRequestSchema.parse(valid)).toEqual(valid);
    expect(changePasswordRequestSchema.parse(spaced)).toEqual(spaced);
  });

  it('refuses a new password equal to the current one, on the newPassword field', () => {
    const result = changePasswordRequestSchema.safeParse({
      currentPassword: valid.newPassword,
      newPassword: valid.newPassword,
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]).toMatchObject({
      path: ['newPassword'],
      message: 'Choose a password different from your current one',
    });
  });

  it('treats passwords as case- and space-sensitive when comparing them', () => {
    const base = 'Same Letters Here';
    expect(
      changePasswordRequestSchema.safeParse({
        currentPassword: base,
        newPassword: base.toLowerCase(),
      }).success,
    ).toBe(true);
    expect(
      changePasswordRequestSchema.safeParse({ currentPassword: base, newPassword: `${base} ` })
        .success,
    ).toBe(true);
  });

  it('applies the 12–128 character policy to the new password', () => {
    const parse = (newPassword: string) =>
      changePasswordRequestSchema.safeParse({ ...valid, newPassword });
    expect(parse('a'.repeat(11)).error?.issues[0]).toMatchObject({
      path: ['newPassword'],
      message: 'Use at least 12 characters',
    });
    expect(parse('a'.repeat(12)).success).toBe(true);
    expect(parse('a'.repeat(128)).success).toBe(true);
    expect(parse('a'.repeat(129)).error?.issues[0]).toMatchObject({
      path: ['newPassword'],
      message: 'Use at most 128 characters',
    });
  });

  it('only bounds the current password, so an older, shorter one can still be proven', () => {
    const parse = (currentPassword: string) =>
      changePasswordRequestSchema.safeParse({ ...valid, currentPassword });
    expect(parse('short').success).toBe(true);
    expect(parse('').error?.issues[0]).toMatchObject({
      path: ['currentPassword'],
      message: 'Enter your current password',
    });
    expect(parse('a'.repeat(129)).success).toBe(false);
  });

  it('rejects missing fields, wrong types and other shapes', () => {
    for (const body of [
      {},
      { currentPassword: valid.currentPassword },
      { newPassword: valid.newPassword },
      { currentPassword: 123456789012, newPassword: valid.newPassword },
      { currentPassword: valid.currentPassword, newPassword: null },
      null,
      'password',
    ]) {
      expect(changePasswordRequestSchema.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });

  it('rejects any field that could pick whose password changes', () => {
    for (const extra of [{ userId: USER_ID }, { email: 'someone@example.com' }]) {
      const result = changePasswordRequestSchema.safeParse({ ...valid, ...extra });
      expect(result.success).toBe(false);
      expect(issuePaths(result)).toEqual(['']);
    }
  });
});

describe('accountSessionParamsSchema', () => {
  it('accepts a session UUID and nothing else', () => {
    expect(accountSessionParamsSchema.parse({ sessionId: SESSION_ID })).toEqual({
      sessionId: SESSION_ID,
    });
    for (const sessionId of ['current', 'all', '1', '']) {
      expect(accountSessionParamsSchema.safeParse({ sessionId }).success).toBe(false);
    }
  });
});

describe('accountSessionSchema', () => {
  const session = {
    id: SESSION_ID,
    current: true,
    createdAt: '2026-11-07T08:00:00.000Z',
    lastSeenAt: '2026-11-07T11:59:00.000Z',
    expiresAt: '2026-11-21T08:00:00.000Z',
    idleExpiresAt: '2026-11-07T23:59:00.000Z',
    userAgent: 'Chrome on Windows',
    ipAddress: '203.0.113.7',
  };

  it('accepts a session as the API describes it', () => {
    expect(accountSessionSchema.parse(session)).toEqual(session);
  });

  it('allows an unknown browser and address as null', () => {
    const unknown = { ...session, userAgent: null, ipAddress: null };
    expect(accountSessionSchema.parse(unknown)).toEqual(unknown);
  });

  it('accepts IPv6 and IPv4-mapped addresses', () => {
    for (const ipAddress of ['2001:db8::1', '::ffff:127.0.0.1', '::1']) {
      expect(accountSessionSchema.safeParse({ ...session, ipAddress }).success).toBe(true);
    }
  });

  it('rejects empty strings where null means "unknown", and oversized values', () => {
    for (const change of [
      { userAgent: '' },
      { ipAddress: '' },
      { userAgent: 'x'.repeat(201) },
      { ipAddress: '1'.repeat(46) },
    ]) {
      expect(accountSessionSchema.safeParse({ ...session, ...change }).success).toBe(false);
    }
  });

  it.each(['tokenHash', 'token', 'userId', 'activeOrganizationId', 'revokedAt'])(
    'rejects a leaked %s instead of passing it through',
    (field) => {
      const result = accountSessionSchema.safeParse({ ...session, [field]: 'leaked' });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]).toMatchObject({ code: 'unrecognized_keys', keys: [field] });
    },
  );

  it('requires every field, an opaque UUID and ISO timestamps', () => {
    for (const key of Object.keys(session)) {
      const { [key as keyof typeof session]: _omitted, ...missing } = session;
      expect(accountSessionSchema.safeParse(missing).success, key).toBe(false);
    }
    for (const change of [
      { id: 'abc' },
      { current: 'yes' },
      { createdAt: '2026-11-07' },
      { lastSeenAt: 'yesterday' },
      { expiresAt: 1_700_000_000_000 },
    ]) {
      expect(accountSessionSchema.safeParse({ ...session, ...change }).success).toBe(false);
    }
  });

  it('keeps the timestamps in order, comparing instants rather than text', () => {
    expect(
      accountSessionSchema.safeParse({ ...session, lastSeenAt: '2026-11-07T07:59:59.999Z' }).error
        ?.issues[0]?.path,
    ).toEqual(['lastSeenAt']);
    expect(
      accountSessionSchema.safeParse({ ...session, idleExpiresAt: '2026-11-21T08:00:00.001Z' })
        .error?.issues[0]?.path,
    ).toEqual(['idleExpiresAt']);
    // Equal instants written differently: "…00Z" and "…00.000Z".
    expect(
      accountSessionSchema.safeParse({
        ...session,
        createdAt: '2026-11-07T08:00:00Z',
        lastSeenAt: '2026-11-07T08:00:00.000Z',
        idleExpiresAt: '2026-11-21T08:00:00.000Z',
        expiresAt: '2026-11-21T08:00:00Z',
      }).success,
    ).toBe(true);
  });
});

describe('accountSessionListResponseSchema', () => {
  const at = (minutes: number) => new Date(Date.UTC(2026, 10, 7, 8, minutes)).toISOString();
  const session = (id: number, current = false) => ({
    id: `6f1c2b7e-0000-4000-8000-${String(id).padStart(12, '0')}`,
    current,
    createdAt: at(0),
    lastSeenAt: at(id),
    expiresAt: '2026-11-21T08:00:00.000Z',
    idleExpiresAt: '2026-11-07T20:00:00.000Z',
    userAgent: null,
    ipAddress: null,
  });

  it('accepts the current session with others, or none at all', () => {
    const list = { data: [session(1, true), session(2), session(3)] };
    expect(accountSessionListResponseSchema.parse(list)).toEqual(list);
    expect(accountSessionListResponseSchema.parse({ data: [] })).toEqual({ data: [] });
  });

  it('refuses two current sessions', () => {
    const result = accountSessionListResponseSchema.safeParse({
      data: [session(1, true), session(2, true)],
    });
    expect(result.success).toBe(false);
    expect(issuePaths(result)).toEqual(['data']);
  });

  it(`lists at most ${ACCOUNT_SESSION_LIST_LIMIT} sessions`, () => {
    const many = Array.from({ length: ACCOUNT_SESSION_LIST_LIMIT + 1 }, (_, i) => session(i + 1));
    expect(accountSessionListResponseSchema.safeParse({ data: many.slice(0, -1) }).success).toBe(
      true,
    );
    expect(accountSessionListResponseSchema.safeParse({ data: many }).success).toBe(false);
  });

  it('rejects a leaked field in any listed session, and a bare array or extra envelope keys', () => {
    expect(
      accountSessionListResponseSchema.safeParse({
        data: [session(1, true), { ...session(2), tokenHash: 'abc' }],
      }).success,
    ).toBe(false);
    expect(accountSessionListResponseSchema.safeParse([session(1)]).success).toBe(false);
    expect(accountSessionListResponseSchema.safeParse({ data: [], userId: USER_ID }).success).toBe(
      false,
    );
  });
});

describe('revokeOtherSessionsResponseSchema', () => {
  it('reports a whole, non-negative count and nothing else', () => {
    expect(revokeOtherSessionsResponseSchema.parse({ revokedCount: 0 })).toEqual({
      revokedCount: 0,
    });
    for (const body of [
      { revokedCount: -1 },
      { revokedCount: 1.5 },
      {},
      { revokedCount: 2, ids: [] },
    ]) {
      expect(revokeOtherSessionsResponseSchema.safeParse(body).success).toBe(false);
    }
  });
});
