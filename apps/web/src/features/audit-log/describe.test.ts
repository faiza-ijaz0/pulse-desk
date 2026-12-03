import { AUDIT_ACTIONS, type AuditDetails, type AuditEntry } from '@pulsedesk/shared';
import { describe, expect, it } from 'vitest';
import { ACTION_LABELS, describeEntry, detailRows, formatMinutes } from './describe';

const MAYA = {
  userId: '11111111-1111-4111-8111-111111111111',
  currentName: 'Maya Chen',
  currentEmail: 'maya@example.com',
};
const JONAH = {
  userId: '22222222-2222-4222-8222-222222222222',
  currentName: 'Jonah Reyes',
  currentEmail: 'jonah@example.com',
};

function entry(details: AuditDetails, target: AuditEntry['target'] = null): AuditEntry {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    action: details.type === 'unknown' ? 'something.new' : details.type,
    category: null,
    createdAt: '2026-11-01T10:00:00.000Z',
    actor: MAYA,
    target,
    details,
    requestId: 'req-1',
  };
}

const member = { type: 'Membership', id: JONAH.userId, label: 'Jonah Reyes' } as const;
const team = { type: 'Team', id: MAYA.userId, label: 'Billing' } as const;
const org = { type: 'Organization', id: MAYA.userId, label: 'Brightwave Energy' } as const;
const customer = { type: 'Customer', id: MAYA.userId, label: 'Ada Lovelace' } as const;

/** One entry per action, with the sentence it must read as. */
const CASES: [AuditEntry, string][] = [
  [entry({ type: 'organization.created' }, org), 'Created the organization “Brightwave Energy”'],
  [
    entry({ type: 'organization.updated', name: { from: 'Old', to: 'New' } }, org),
    'Changed the organization’s name',
  ],
  [
    entry({
      type: 'organization.ownership_transferred',
      previousOwner: MAYA,
      newOwner: JONAH,
      newOwnerPreviousRole: 'AGENT',
      previousOwnerNewRole: 'ADMIN',
    }),
    'Transferred ownership to Jonah Reyes',
  ],
  [
    entry({ type: 'membership.role_changed', from: 'AGENT', to: 'ADMIN' }, member),
    'Changed Jonah Reyes’s role from Agent to Admin',
  ],
  [
    entry({ type: 'membership.removed', role: 'AGENT' }, member),
    'Removed Jonah Reyes (Agent) from the organization',
  ],
  [entry({ type: 'membership.left', role: 'ADMIN' }, member), 'Left the organization (was Admin)'],
  [
    entry({
      type: 'invitation.created',
      email: 'new@example.com',
      role: 'AGENT',
      expiresAt: '2026-11-08T10:00:00.000Z',
      replacedEarlierInvitation: false,
    }),
    'Invited new@example.com as Agent',
  ],
  [
    entry({
      type: 'invitation.revoked',
      email: 'new@example.com',
      role: 'AGENT',
      reason: 'inviter_left',
    }),
    'Withdrew the invitation for new@example.com because the person who sent it left the organization',
  ],
  [
    entry({
      type: 'invitation.accepted',
      email: 'new@example.com',
      role: 'AGENT',
      newAccount: true,
    }),
    'Joined as Agent from the invitation for new@example.com',
  ],
  [
    entry({ type: 'invitation.accept_refused', reason: 'email_mismatch' }),
    'An account with a different email attempted to accept this invitation.',
  ],
  [entry({ type: 'team.created', name: 'Billing' }, team), 'Created the team “Billing”'],
  [
    entry({ type: 'team.renamed', name: { from: 'Bills', to: 'Billing' } }, team),
    'Renamed the team “Bills” to “Billing”',
  ],
  [
    entry({ type: 'team.deleted', name: 'Billing', ticketCount: 1 }, team),
    'Deleted the team “Billing” (1 ticket unassigned)',
  ],
  [entry({ type: 'team.member_added', member: JONAH }, team), 'Added Jonah Reyes to “Billing”'],
  [
    entry({ type: 'team.member_removed', member: null }, team),
    'Removed a deleted account from “Billing”',
  ],
  [entry({ type: 'tag.created', name: 'vip', color: 'amber' }), 'Created the tag “vip”'],
  [
    entry({
      type: 'tag.updated',
      name: { from: 'VIP', to: 'vip' },
      color: { from: null, to: 'amber' },
    }),
    'Renamed the tag “VIP” to “vip”',
  ],
  [
    entry({ type: 'tag.deleted', name: 'vip', ticketCount: 3 }),
    'Deleted the tag “vip” (removed from 3 tickets)',
  ],
  [
    entry(
      {
        type: 'customer.updated',
        name: { from: null, to: 'Ada Lovelace' },
        email: { from: 'a@x.com', to: 'ada@x.com' },
      },
      customer,
    ),
    'Edited the customer Ada Lovelace',
  ],
  [
    entry({
      type: 'sla_policy.created',
      name: 'Default',
      targets: { HIGH: { firstResponseMinutes: 60, resolutionMinutes: 480 } },
    }),
    'Created the SLA policy “Default”',
  ],
  [
    entry({
      type: 'sla_policy.updated',
      targets: { HIGH: { resolutionMinutes: { from: 480, to: 360 } }, URGENT: {} },
    }),
    'Changed SLA targets for high, urgent priority',
  ],
];

describe('describeEntry', () => {
  it('covers all 21 recorded actions', () => {
    expect(new Set(CASES.map(([e]) => e.details.type))).toEqual(new Set(AUDIT_ACTIONS));
    expect(Object.keys(ACTION_LABELS).sort()).toEqual([...AUDIT_ACTIONS].sort());
  });

  it.each(CASES.map(([e, text]) => [e.details.type, e, text] as const))(
    'describes %s',
    (_type, value, text) => {
      expect(describeEntry(value)).toBe(text);
    },
  );

  it('describes an action it doesn’t know without any stored data', () => {
    expect(describeEntry(entry({ type: 'unknown' }))).toBe(
      'Recorded an action this page doesn’t describe yet',
    );
    expect(detailRows(entry({ type: 'unknown' }))).toEqual([
      { label: 'Recorded as', value: 'something.new' },
    ]);
  });
});

describe('detailRows', () => {
  it('lists before and after values', () => {
    expect(
      detailRows(entry({ type: 'membership.role_changed', from: 'AGENT', to: 'OWNER' }, member)),
    ).toEqual([{ label: 'Role', value: 'Agent → Owner' }]);
    expect(
      detailRows(
        entry({
          type: 'customer.updated',
          name: { from: null, to: 'Ada' },
          email: { from: 'a@x.com', to: 'ada@x.com' },
        }),
      ),
    ).toEqual([
      { label: 'Name', value: '(none) → Ada' },
      { label: 'Email', value: 'a@x.com → ada@x.com' },
    ]);
  });

  it('formats SLA targets in their largest whole unit', () => {
    expect(formatMinutes(1440)).toBe('1 day');
    expect(formatMinutes(480)).toBe('8 hours');
    expect(formatMinutes(45)).toBe('45 minutes');
    expect(
      detailRows(
        entry({
          type: 'sla_policy.updated',
          targets: { HIGH: { resolutionMinutes: { from: null, to: 360 } } },
        }),
      ),
    ).toEqual([{ label: 'High', value: 'resolution not set → 6 hours' }]);
  });

  it('never says who attempted a refused invitation acceptance', () => {
    const refused = entry({ type: 'invitation.accept_refused', reason: 'email_mismatch' });
    const text = JSON.stringify([describeEntry(refused), detailRows(refused)]);
    expect(text).not.toContain('Maya');
    expect(text).not.toContain('maya@example.com');
    expect(text).toMatch(/isn’t a member/);
  });
});
