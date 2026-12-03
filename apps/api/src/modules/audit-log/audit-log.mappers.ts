import {
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
  TICKET_PRIORITIES,
  categoryOfAction,
  roleSchema,
  type AuditAction,
  type AuditDetails,
  type AuditEntry,
  type AuditPerson,
  type AuditTarget,
} from '@pulsedesk/shared';
import { z } from 'zod';
import type { AuditRow, LabelLookups, Labels, PersonRow } from './audit-log.repository.ts';

/*
 * The allowlist: one entry per recorded action, with the stored metadata fields it may read
 * (and their types), the people it refers to, and how its details are built. The input
 * schemas are deliberately *not* strict: an extra stored field is dropped, never passed on.
 * Metadata that doesn't match (an older or damaged row) becomes `unknown`: the entry is still
 * listed, without details. Nothing here returns stored metadata as is.
 */

type Someone = (userId: string) => AuditPerson | null;

type ActionSpec<S extends z.ZodType> = {
  stored: S;
  /** Users named in the metadata (besides the actor and a Membership target). */
  users?: (data: z.output<S>) => string[];
  details: (data: z.output<S>, someone: Someone) => AuditDetails;
};

const spec = <S extends z.ZodType>(value: ActionSpec<S>) => value;

const fromTo = <T extends z.ZodType>(value: T) => z.object({ from: value, to: value });
const uuid = z.uuid();
const minutes = z.int().min(0);
const minutesChange = z.object({ from: minutes.nullable(), to: minutes });
const perPriority = <T extends z.ZodType>(value: T) =>
  z.object(
    Object.fromEntries(TICKET_PRIORITIES.map((priority) => [priority, value.optional()])) as Record<
      (typeof TICKET_PRIORITIES)[number],
      z.ZodOptional<T>
    >,
  );
const tagColor = z.string().max(32).nullable();
const named = z.object({ name: z.string() });
const deletedWithTickets = z.object({ name: z.string(), ticketCount: z.int().min(0) });
const teamMember = z.object({ userId: uuid });
const role = z.object({ role: roleSchema });

const SPECS: Record<AuditAction, ActionSpec<z.ZodType>> = {
  'organization.created': spec({
    stored: z.object({}),
    details: () => ({ type: 'organization.created' }),
  }),
  'organization.updated': spec({
    stored: z.object({
      name: fromTo(z.string()).optional(),
      autoCloseEnabled: fromTo(z.boolean()).optional(),
      autoCloseAfterMinutes: fromTo(z.int()).optional(),
    }),
    details: (d) => ({
      type: 'organization.updated',
      ...(d.name && { name: d.name }),
      ...(d.autoCloseEnabled && { autoCloseEnabled: d.autoCloseEnabled }),
      ...(d.autoCloseAfterMinutes && { autoCloseAfterMinutes: d.autoCloseAfterMinutes }),
    }),
  }),
  'organization.ownership_transferred': spec({
    stored: z.object({
      fromUserId: uuid,
      toUserId: uuid,
      newOwnerPreviousRole: roleSchema,
      previousOwnerNewRole: roleSchema,
    }),
    users: (d) => [d.fromUserId, d.toUserId],
    details: (d, someone) => ({
      type: 'organization.ownership_transferred',
      previousOwner: someone(d.fromUserId),
      newOwner: someone(d.toUserId),
      newOwnerPreviousRole: d.newOwnerPreviousRole,
      previousOwnerNewRole: d.previousOwnerNewRole,
    }),
  }),
  'membership.role_changed': spec({
    stored: z.object({ from: roleSchema, to: roleSchema }),
    details: (d) => ({ type: 'membership.role_changed', from: d.from, to: d.to }),
  }),
  'membership.removed': spec({
    stored: role,
    details: (d) => ({ type: 'membership.removed', role: d.role }),
  }),
  'membership.left': spec({
    stored: role,
    details: (d) => ({ type: 'membership.left', role: d.role }),
  }),
  'invitation.created': spec({
    stored: z.object({
      email: z.string(),
      role: roleSchema,
      expiresAt: z.iso.datetime(),
      replacedInvitationId: uuid.optional(),
    }),
    details: (d) => ({
      type: 'invitation.created',
      email: d.email,
      role: d.role,
      expiresAt: d.expiresAt,
      replacedEarlierInvitation: d.replacedInvitationId !== undefined,
    }),
  }),
  'invitation.revoked': spec({
    stored: z.object({
      email: z.string(),
      role: roleSchema,
      reason: z.enum(['inviter_removed', 'inviter_demoted', 'inviter_left']).optional(),
    }),
    details: (d) => ({
      type: 'invitation.revoked',
      email: d.email,
      role: d.role,
      reason: d.reason ?? null,
    }),
  }),
  'invitation.accepted': spec({
    stored: z.object({ email: z.string(), role: roleSchema, newAccount: z.boolean() }),
    details: (d) => ({
      type: 'invitation.accepted',
      email: d.email,
      role: d.role,
      newAccount: d.newAccount,
    }),
  }),
  // Who tried is not shown (decision for M7): only the reason, never the account.
  'invitation.accept_refused': spec({
    stored: z.object({ reason: z.literal('email_mismatch') }),
    details: (d) => ({ type: 'invitation.accept_refused', reason: d.reason }),
  }),
  'team.created': spec({
    stored: named,
    details: (d) => ({ type: 'team.created', name: d.name }),
  }),
  'team.renamed': spec({
    stored: z.object({ name: fromTo(z.string()) }),
    details: (d) => ({ type: 'team.renamed', name: d.name }),
  }),
  'team.deleted': spec({
    stored: deletedWithTickets,
    details: (d) => ({ type: 'team.deleted', name: d.name, ticketCount: d.ticketCount }),
  }),
  'team.member_added': spec({
    stored: teamMember,
    users: (d) => [d.userId],
    details: (d, someone) => ({ type: 'team.member_added', member: someone(d.userId) }),
  }),
  'team.member_removed': spec({
    stored: teamMember,
    users: (d) => [d.userId],
    details: (d, someone) => ({ type: 'team.member_removed', member: someone(d.userId) }),
  }),
  'tag.created': spec({
    stored: z.object({ name: z.string(), color: tagColor }),
    details: (d) => ({ type: 'tag.created', name: d.name, color: d.color }),
  }),
  'tag.updated': spec({
    stored: z.object({ name: fromTo(z.string()), color: fromTo(tagColor) }),
    details: (d) => ({ type: 'tag.updated', name: d.name, color: d.color }),
  }),
  'tag.deleted': spec({
    stored: deletedWithTickets,
    details: (d) => ({ type: 'tag.deleted', name: d.name, ticketCount: d.ticketCount }),
  }),
  'customer.updated': spec({
    stored: z.object({ name: fromTo(z.string().nullable()), email: fromTo(z.string()) }),
    details: (d) => ({ type: 'customer.updated', name: d.name, email: d.email }),
  }),
  'sla_policy.created': spec({
    stored: z.object({
      name: z.string(),
      targets: perPriority(z.object({ firstResponseMinutes: minutes, resolutionMinutes: minutes })),
    }),
    details: (d) => ({ type: 'sla_policy.created', name: d.name, targets: d.targets }),
  }),
  'sla_policy.updated': spec({
    stored: z.object({
      targets: perPriority(
        z.object({
          firstResponseMinutes: minutesChange.optional(),
          resolutionMinutes: minutesChange.optional(),
        }),
      ),
    }),
    details: (d) => ({ type: 'sla_policy.updated', targets: d.targets }),
  }),
};

function knownAction(action: string): AuditAction | null {
  return (AUDIT_ACTIONS as string[]).includes(action) ? (action as AuditAction) : null;
}

/** The row's spec and its metadata narrowed to the allowlist, or null (unknown, or doesn't fit). */
function readRow(row: AuditRow): { spec: ActionSpec<z.ZodType>; data: unknown } | null {
  const action = knownAction(row.action);
  if (!action) return null;
  const rowSpec = SPECS[action];
  const parsed = rowSpec.stored.safeParse(row.metadata ?? {});
  return parsed.success ? { spec: rowSpec, data: parsed.data } : null;
}

/**
 * Whether an entry shows its actor. A refused invitation acceptance was attempted by an
 * account that isn't a member; who it was is deliberately not shown (decision for M7).
 */
function showsActor(row: AuditRow): boolean {
  return row.action !== 'invitation.accept_refused';
}

/** Every ID a page needs a current label for, so each kind is fetched in one query. */
export function lookupsFor(rows: AuditRow[]): LabelLookups {
  const ids = {
    userIds: new Set<string>(),
    teamIds: new Set<string>(),
    tagIds: new Set<string>(),
    customerIds: new Set<string>(),
    slaPolicyIds: new Set<string>(),
    invitationIds: new Set<string>(),
  };
  let organization = false;
  for (const row of rows) {
    if (row.actorUserId && showsActor(row)) ids.userIds.add(row.actorUserId);
    const read = readRow(row);
    for (const userId of read?.spec.users?.(read.data) ?? []) ids.userIds.add(userId);
    const id = row.targetId;
    if (!id || !uuid.safeParse(id).success) continue;
    if (row.targetType === 'Organization') organization = true;
    else if (row.targetType === 'Membership') ids.userIds.add(id);
    else if (row.targetType === 'Team') ids.teamIds.add(id);
    else if (row.targetType === 'Tag') ids.tagIds.add(id);
    else if (row.targetType === 'Customer') ids.customerIds.add(id);
    else if (row.targetType === 'SlaPolicy') ids.slaPolicyIds.add(id);
    else if (row.targetType === 'Invitation') ids.invitationIds.add(id);
  }
  return {
    userIds: [...ids.userIds],
    teamIds: [...ids.teamIds],
    tagIds: [...ids.tagIds],
    customerIds: [...ids.customerIds],
    slaPolicyIds: [...ids.slaPolicyIds],
    invitationIds: [...ids.invitationIds],
    organization,
  };
}

function person(row: PersonRow | undefined): AuditPerson | null {
  return row ? { userId: row.id, currentName: row.name, currentEmail: row.email } : null;
}

/** The name recorded with the event, for a target that no longer exists. */
function recordedName(details: AuditDetails): string | null {
  switch (details.type) {
    case 'team.created':
    case 'team.deleted':
    case 'tag.created':
    case 'tag.deleted':
    case 'sla_policy.created':
      return details.name;
    case 'team.renamed':
    case 'tag.updated':
      return details.name.to;
    case 'invitation.created':
    case 'invitation.revoked':
    case 'invitation.accepted':
      return details.email;
    default:
      return null;
  }
}

function currentLabel(type: AuditTarget['type'], id: string, labels: Labels): string | null {
  switch (type) {
    case 'Organization':
      return labels.organizationName;
    case 'Membership':
      return labels.people.get(id)?.name ?? null;
    case 'Team':
      return labels.teams.get(id) ?? null;
    case 'Tag':
      return labels.tags.get(id) ?? null;
    case 'Customer':
      return labels.customers.get(id) ?? null;
    case 'SlaPolicy':
      return labels.slaPolicies.get(id) ?? null;
    case 'Invitation':
      return labels.invitations.get(id) ?? null;
  }
}

function targetOf(row: AuditRow, details: AuditDetails, labels: Labels): AuditTarget | null {
  const type = AUDIT_TARGET_TYPES.find((known) => known === row.targetType);
  if (!type || !row.targetId || !uuid.safeParse(row.targetId).success) return null;
  return {
    type,
    id: row.targetId,
    label: currentLabel(type, row.targetId, labels) ?? recordedName(details),
  };
}

/** One response entry, built field by field from the allowlist. */
export function toEntry(row: AuditRow, labels: Labels): AuditEntry {
  const someone: Someone = (userId) => person(labels.people.get(userId));
  const read = readRow(row);
  const details: AuditDetails = read ? read.spec.details(read.data, someone) : { type: 'unknown' };
  const action = knownAction(row.action);
  return {
    id: row.id,
    action: row.action.slice(0, 100),
    category: action ? categoryOfAction(action) : null,
    createdAt: row.createdAt.toISOString(),
    actor: row.actorUserId && showsActor(row) ? someone(row.actorUserId) : null,
    target: targetOf(row, details, labels),
    details,
    requestId: row.requestId,
  };
}
