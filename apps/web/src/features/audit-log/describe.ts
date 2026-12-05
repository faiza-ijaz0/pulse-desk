import {
  TICKET_PRIORITIES,
  type AuditCategory,
  type AuditDetails,
  type AuditEntry,
  type AuditPerson,
  type Role,
  type TicketPriority,
} from '@pulsedesk/shared';
import { ROLE_LABELS } from '@/features/auth/role-label';
import { durationFromMinutes } from '@/features/sla/sla-duration';

// Human descriptions of audit entries, built only from the typed contract (never from stored
// metadata, which the API doesn't send). People and items appear by their *current* names.

export const CATEGORY_LABELS: Record<AuditCategory, string> = {
  organization: 'Organization',
  members: 'Members',
  invitations: 'Invitations',
  teams: 'Teams',
  tags: 'Tags',
  customers: 'Customers',
  sla: 'SLA policy',
};

export const ACTION_LABELS: Record<Exclude<AuditDetails['type'], 'unknown'>, string> = {
  'organization.created': 'Organization created',
  'organization.updated': 'Organization settings changed',
  'organization.ownership_transferred': 'Ownership transferred',
  'membership.role_changed': 'Role changed',
  'membership.removed': 'Member removed',
  'membership.left': 'Member left',
  'invitation.created': 'Invitation sent',
  'invitation.revoked': 'Invitation withdrawn',
  'invitation.accepted': 'Invitation accepted',
  'invitation.accept_refused': 'Invitation refused',
  'team.created': 'Team created',
  'team.renamed': 'Team renamed',
  'team.deleted': 'Team deleted',
  'team.member_added': 'Added to team',
  'team.member_removed': 'Removed from team',
  'tag.created': 'Tag created',
  'tag.updated': 'Tag changed',
  'tag.deleted': 'Tag deleted',
  'customer.updated': 'Customer edited',
  'sla_policy.created': 'SLA policy created',
  'sla_policy.updated': 'SLA targets changed',
};

const PRIORITY_LABELS: Record<TicketPriority, string> = {
  LOW: 'Low',
  NORMAL: 'Normal',
  HIGH: 'High',
  URGENT: 'Urgent',
};

const role = (value: Role) => ROLE_LABELS[value];
const quoted = (value: string) => `“${value}”`;
const ticketCount = (count: number) => `${count} ${count === 1 ? 'ticket' : 'tickets'}`;

/** A person by current name, or a placeholder for an account that no longer exists. */
export function personName(person: AuditPerson | null): string {
  return person?.currentName ?? 'a deleted account';
}

function targetName(entry: AuditEntry, fallback: string): string {
  return entry.target?.label ?? fallback;
}

export function formatMinutes(minutes: number): string {
  const { value, unit } = durationFromMinutes(minutes);
  const singular = unit.slice(0, -1);
  return `${value} ${value === 1 ? singular : unit}`;
}

const REVOKE_REASONS = {
  inviter_removed: 'the person who sent it was removed',
  inviter_demoted: 'the person who sent it can no longer invite',
  inviter_left: 'the person who sent it left the organization',
} as const;

/** One sentence: what happened. The actor is shown separately ("Who"). */
export function describeEntry(entry: AuditEntry): string {
  const d = entry.details;
  switch (d.type) {
    case 'organization.created':
      return `Created the organization ${quoted(targetName(entry, 'this organization'))}`;
    case 'organization.updated': {
      const changed = [
        d.name && 'name',
        d.autoCloseEnabled && 'auto-close',
        d.autoCloseAfterMinutes && 'auto-close delay',
      ].filter(Boolean);
      return changed.length > 0
        ? `Changed the organization’s ${changed.join(', ')}`
        : 'Changed the organization’s settings';
    }
    case 'organization.ownership_transferred':
      return `Transferred ownership to ${personName(d.newOwner)}`;
    case 'membership.role_changed':
      return `Changed ${targetName(entry, 'a member')}’s role from ${role(d.from)} to ${role(d.to)}`;
    case 'membership.removed':
      return `Removed ${targetName(entry, 'a member')} (${role(d.role)}) from the organization`;
    case 'membership.left':
      return `Left the organization (was ${role(d.role)})`;
    case 'invitation.created':
      return `Invited ${d.email} as ${role(d.role)}`;
    case 'invitation.revoked':
      return d.reason
        ? `Withdrew the invitation for ${d.email} because ${REVOKE_REASONS[d.reason]}`
        : `Withdrew the invitation for ${d.email}`;
    case 'invitation.accepted':
      return `Joined as ${role(d.role)} from the invitation for ${d.email}`;
    case 'invitation.accept_refused':
      return 'An account with a different email attempted to accept this invitation.';
    case 'team.created':
      return `Created the team ${quoted(d.name)}`;
    case 'team.renamed':
      return `Renamed the team ${quoted(d.name.from)} to ${quoted(d.name.to)}`;
    case 'team.deleted':
      return `Deleted the team ${quoted(d.name)} (${ticketCount(d.ticketCount)} unassigned)`;
    case 'team.member_added':
      return `Added ${personName(d.member)} to ${quoted(targetName(entry, 'a team'))}`;
    case 'team.member_removed':
      return `Removed ${personName(d.member)} from ${quoted(targetName(entry, 'a team'))}`;
    case 'tag.created':
      return `Created the tag ${quoted(d.name)}`;
    case 'tag.updated':
      return d.name.from === d.name.to
        ? `Changed the tag ${quoted(d.name.to)}`
        : `Renamed the tag ${quoted(d.name.from)} to ${quoted(d.name.to)}`;
    case 'tag.deleted':
      return `Deleted the tag ${quoted(d.name)} (removed from ${ticketCount(d.ticketCount)})`;
    case 'customer.updated':
      return `Edited the customer ${targetName(entry, d.email.to)}`;
    case 'sla_policy.created':
      return `Created the SLA policy ${quoted(d.name)}`;
    case 'sla_policy.updated': {
      const priorities = TICKET_PRIORITIES.filter((p) => d.targets[p]).map((p) =>
        PRIORITY_LABELS[p].toLowerCase(),
      );
      return priorities.length > 0
        ? `Changed SLA targets for ${priorities.join(', ')} priority`
        : 'Changed SLA targets';
    }
    case 'unknown':
      return 'Recorded an action this page doesn’t describe yet';
  }
}

export type DetailRow = { label: string; value: string };

const changeRow = (label: string, from: string, to: string): DetailRow => ({
  label,
  value: `${from} → ${to}`,
});
const none = (value: string | null) => value ?? '(none)';

/** The details shown when an entry is expanded; empty when there is nothing more to say. */
export function detailRows(entry: AuditEntry): DetailRow[] {
  const d = entry.details;
  switch (d.type) {
    case 'organization.updated':
      return [
        ...(d.name ? [changeRow('Name', d.name.from, d.name.to)] : []),
        ...(d.autoCloseEnabled
          ? [
              changeRow(
                'Auto-close',
                d.autoCloseEnabled.from ? 'On' : 'Off',
                d.autoCloseEnabled.to ? 'On' : 'Off',
              ),
            ]
          : []),
        ...(d.autoCloseAfterMinutes
          ? [
              changeRow(
                'Auto-close delay',
                formatMinutes(d.autoCloseAfterMinutes.from),
                formatMinutes(d.autoCloseAfterMinutes.to),
              ),
            ]
          : []),
      ];
    case 'organization.ownership_transferred':
      return [
        {
          label: 'Previous owner',
          value: `${personName(d.previousOwner)}, now ${role(d.previousOwnerNewRole)}`,
        },
        {
          label: 'New owner',
          value: `${personName(d.newOwner)}, was ${role(d.newOwnerPreviousRole)}`,
        },
      ];
    case 'membership.role_changed':
      return [changeRow('Role', role(d.from), role(d.to))];
    case 'membership.removed':
    case 'membership.left':
      return [{ label: 'Role', value: role(d.role) }];
    case 'invitation.created':
      return [
        { label: 'Email', value: d.email },
        { label: 'Role', value: role(d.role) },
        { label: 'Expires', value: new Date(d.expiresAt).toLocaleString() },
        ...(d.replacedEarlierInvitation
          ? [{ label: 'Replaced', value: 'An earlier invitation to this email' }]
          : []),
      ];
    case 'invitation.revoked':
      return [
        { label: 'Email', value: d.email },
        { label: 'Role', value: role(d.role) },
        { label: 'Why', value: d.reason ? REVOKE_REASONS[d.reason] : 'Withdrawn manually' },
      ];
    case 'invitation.accepted':
      return [
        { label: 'Email', value: d.email },
        { label: 'Role', value: role(d.role) },
        {
          label: 'Account',
          value: d.newAccount ? 'Created from the invitation' : 'Existing account',
        },
      ];
    case 'invitation.accept_refused':
      return [
        { label: 'Why', value: 'The account’s email doesn’t match the invitation’s' },
        { label: 'Who', value: 'Not shown: the account isn’t a member of this organization' },
      ];
    case 'team.renamed':
      return [changeRow('Name', d.name.from, d.name.to)];
    case 'team.deleted':
    case 'tag.deleted':
      return [
        { label: 'Name', value: d.name },
        { label: 'Tickets affected', value: String(d.ticketCount) },
      ];
    case 'team.member_added':
    case 'team.member_removed':
      return [{ label: 'Member', value: personName(d.member) }];
    case 'tag.created':
      return [{ label: 'Color', value: none(d.color) }];
    case 'tag.updated':
      return [
        changeRow('Name', d.name.from, d.name.to),
        changeRow('Color', none(d.color.from), none(d.color.to)),
      ];
    case 'customer.updated':
      return [
        changeRow('Name', none(d.name.from), none(d.name.to)),
        changeRow('Email', d.email.from, d.email.to),
      ];
    case 'sla_policy.created':
      return TICKET_PRIORITIES.flatMap((p) => {
        const target = d.targets[p];
        return target
          ? [
              {
                label: PRIORITY_LABELS[p],
                value: `First response ${formatMinutes(target.firstResponseMinutes)} · resolution ${formatMinutes(target.resolutionMinutes)}`,
              },
            ]
          : [];
      });
    case 'sla_policy.updated':
      return TICKET_PRIORITIES.flatMap((p) => {
        const change = d.targets[p];
        if (!change) return [];
        const parts = [
          change.firstResponseMinutes &&
            `first response ${change.firstResponseMinutes.from === null ? 'not set' : formatMinutes(change.firstResponseMinutes.from)} → ${formatMinutes(change.firstResponseMinutes.to)}`,
          change.resolutionMinutes &&
            `resolution ${change.resolutionMinutes.from === null ? 'not set' : formatMinutes(change.resolutionMinutes.from)} → ${formatMinutes(change.resolutionMinutes.to)}`,
        ].filter(Boolean);
        return [{ label: PRIORITY_LABELS[p], value: parts.join(' · ') }];
      });
    case 'unknown':
      return [{ label: 'Recorded as', value: entry.action }];
    default:
      return [];
  }
}
