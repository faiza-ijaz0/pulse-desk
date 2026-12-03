import { describe, expect, it } from 'vitest';
import {
  AUTO_CLOSE_MAX_MINUTES,
  AUTO_CLOSE_MIN_MINUTES,
  deleteOrganizationRequestSchema,
  organizationSchema,
  transferOwnershipRequestSchema,
  updateOrganizationRequestSchema,
} from './organizations.ts';

describe('organization settings contract', () => {
  it('bounds the auto-close delay exactly like Organization_autoCloseAfterMinutes_check', () => {
    expect(AUTO_CLOSE_MIN_MINUTES).toBe(1);
    expect(AUTO_CLOSE_MAX_MINUTES).toBe(525_600);
    const ok = (minutes: unknown) =>
      updateOrganizationRequestSchema.safeParse({ autoCloseAfterMinutes: minutes }).success;
    expect([1, 60, 5760, 525_600].map(ok)).toEqual([true, true, true, true]);
    expect([0, -1, 525_601, 1.5, '60', null].map(ok)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it('accepts any subset of settings, and refuses an empty change', () => {
    const parse = (input: unknown) => updateOrganizationRequestSchema.safeParse(input).success;
    expect(parse({ name: 'Acme Support' })).toBe(true);
    expect(parse({ autoCloseEnabled: false })).toBe(true);
    expect(parse({ autoCloseEnabled: true, autoCloseAfterMinutes: 1440 })).toBe(true);
    expect(parse({})).toBe(false);
    expect(parse({ autoCloseEnabled: 'yes' })).toBe(false);
  });

  it('returns the auto-close settings with the organization', () => {
    const base = {
      id: '00000000-0000-4000-8000-000000000001',
      name: 'Acme',
      slug: 'acme-1a2b3c',
      createdAt: '2026-10-20T08:00:00.000Z',
    };
    expect(
      organizationSchema.safeParse({ ...base, autoCloseEnabled: true, autoCloseAfterMinutes: 5760 })
        .success,
    ).toBe(true);
    expect(organizationSchema.safeParse(base).success).toBe(false);
  });
});

const MEMBER_ID = '6f1c2b7e-0000-4000-8000-000000000002';
const ORG_ID = '6f1c2b7e-0000-4000-8000-000000000001';

describe('transferOwnershipRequestSchema', () => {
  it('accepts a member ID and the current password, kept exactly as typed', () => {
    const body = { userId: MEMBER_ID, currentPassword: '  my password  ' };
    expect(transferOwnershipRequestSchema.parse(body)).toEqual(body);
  });

  it('requires a valid member ID and a current password', () => {
    for (const body of [
      {},
      { userId: MEMBER_ID },
      { currentPassword: 'x' },
      { userId: 'not-a-uuid', currentPassword: 'x' },
      { userId: MEMBER_ID, currentPassword: '' },
      { userId: MEMBER_ID, currentPassword: 'x'.repeat(129) },
    ]) {
      expect(transferOwnershipRequestSchema.safeParse(body).success, JSON.stringify(body)).toBe(
        false,
      );
    }
  });

  it('refuses any extra field, such as an organization to act on', () => {
    for (const extra of [
      { organizationId: ORG_ID },
      { role: 'OWNER' },
      { fromUserId: MEMBER_ID },
    ]) {
      const result = transferOwnershipRequestSchema.safeParse({
        userId: MEMBER_ID,
        currentPassword: 'x',
        ...extra,
      });
      expect(result.success, JSON.stringify(extra)).toBe(false);
      expect(result.error?.issues[0]?.code).toBe('unrecognized_keys');
    }
  });
});

describe('deleteOrganizationRequestSchema', () => {
  it('trims the typed name but keeps its case, and keeps the password as typed', () => {
    expect(
      deleteOrganizationRequestSchema.parse({
        confirmationName: '  Acme Support ',
        currentPassword: ' pw ',
      }),
    ).toEqual({ confirmationName: 'Acme Support', currentPassword: ' pw ' });
  });

  it('requires both the name and the current password', () => {
    for (const body of [
      {},
      { confirmationName: 'Acme' },
      { currentPassword: 'x' },
      { confirmationName: '   ', currentPassword: 'x' },
      { confirmationName: 'Acme', currentPassword: '' },
      { confirmationName: 42, currentPassword: 'x' },
    ]) {
      expect(deleteOrganizationRequestSchema.safeParse(body).success, JSON.stringify(body)).toBe(
        false,
      );
    }
  });

  it('refuses any extra field, such as an organization ID', () => {
    const result = deleteOrganizationRequestSchema.safeParse({
      confirmationName: 'Acme',
      currentPassword: 'x',
      organizationId: ORG_ID,
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.code).toBe('unrecognized_keys');
  });
});
