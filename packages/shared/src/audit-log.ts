import { z } from 'zod';
import { decodeCursor, encodeCursor } from './cursor.ts';
import { roleSchema } from './roles.ts';
import { TICKET_PRIORITIES } from './tickets.ts';

// Contracts for `GET /api/v1/audit-log`: the active organization's administrative history,
// for owners and admins (`audit:read`). The organization is the session's; nothing in the query
// can name another. Entries are built from an allowlist per action: stored metadata is never
// passed through, and IP addresses are never part of an entry.

/* ─── Actions and categories ────────────────────────────────────────────────── */

/** Every action the API records, grouped by category. */
export const AUDIT_ACTIONS_BY_CATEGORY = {
  organization: [
    'organization.created',
    'organization.updated',
    'organization.ownership_transferred',
  ],
  members: ['membership.role_changed', 'membership.removed', 'membership.left'],
  invitations: [
    'invitation.created',
    'invitation.revoked',
    'invitation.accepted',
    'invitation.accept_refused',
  ],
  teams: [
    'team.created',
    'team.renamed',
    'team.deleted',
    'team.member_added',
    'team.member_removed',
  ],
  tags: ['tag.created', 'tag.updated', 'tag.deleted'],
  customers: ['customer.updated'],
  sla: ['sla_policy.created', 'sla_policy.updated'],
} as const;

export type AuditCategory = keyof typeof AUDIT_ACTIONS_BY_CATEGORY;
export type AuditAction = (typeof AUDIT_ACTIONS_BY_CATEGORY)[AuditCategory][number];

export const AUDIT_CATEGORIES = Object.keys(AUDIT_ACTIONS_BY_CATEGORY) as AuditCategory[];
export const AUDIT_ACTIONS: AuditAction[] = Object.values(AUDIT_ACTIONS_BY_CATEGORY).flat();

export const auditCategorySchema = z.enum(AUDIT_CATEGORIES as [AuditCategory, ...AuditCategory[]], {
  error: 'Unknown category',
});
export const auditActionSchema = z.enum(AUDIT_ACTIONS as [AuditAction, ...AuditAction[]], {
  error: 'Unknown action',
});

const CATEGORY_OF_ACTION = new Map<string, AuditCategory>(
  AUDIT_CATEGORIES.flatMap((category) =>
    AUDIT_ACTIONS_BY_CATEGORY[category].map((action) => [action, category] as const),
  ),
);

export function categoryOfAction(action: AuditAction): AuditCategory {
  const category = CATEGORY_OF_ACTION.get(action);
  // Unreachable: every action is listed in exactly one category above.
  if (category === undefined) throw new Error(`Unknown audit action: ${action}`);
  return category;
}

/* ─── Query ─────────────────────────────────────────────────────────────────── */

export const AUDIT_LOG_DEFAULT_LIMIT = 50;
export const AUDIT_LOG_MAX_LIMIT = 100;
const MAX_CURSOR_LENGTH = 200;

/** Newest first: the last entry of a page, which the next page starts after. */
export type AuditLogCursor = { createdAt: string; id: string };

const cursorPayloadSchema = z.strictObject({ t: z.iso.datetime(), i: z.uuid() });

export function encodeAuditLogCursor(cursor: AuditLogCursor): string {
  return encodeCursor({ t: cursor.createdAt, i: cursor.id });
}

export function decodeAuditLogCursor(value: string): AuditLogCursor | null {
  const payload = decodeCursor(value, cursorPayloadSchema, MAX_CURSOR_LENGTH);
  return payload && { createdAt: payload.t, id: payload.i };
}

/** One query-string value (a repeated parameter arrives as an array and is refused). */
const single = (message: string) => z.string({ error: message });

/**
 * `GET /audit-log` query. Strict: any other parameter (such as an organization ID) is a 400.
 * `from` is inclusive and `to` exclusive, both instants with an offset (the web app sends the
 * start of the viewer's local days). A category and an action must agree.
 */
export const auditLogQuerySchema = z
  .strictObject({
    category: single('Must be a single value').pipe(auditCategorySchema).optional(),
    action: single('Must be a single value').pipe(auditActionSchema).optional(),
    actorUserId: single('Must be a single value')
      .pipe(z.uuid({ error: 'Must be a user ID' }))
      .optional(),
    from: single('Must be a single value')
      .pipe(z.iso.datetime({ offset: true, error: 'Must be a date and time' }))
      .optional(),
    to: single('Must be a single value')
      .pipe(z.iso.datetime({ offset: true, error: 'Must be a date and time' }))
      .optional(),
    limit: single('Must be a single value')
      .regex(/^\d{1,3}$/, { error: `Must be a whole number from 1 to ${AUDIT_LOG_MAX_LIMIT}` })
      .transform(Number)
      .pipe(
        z
          .int()
          .min(1, { error: 'Must be at least 1' })
          .max(AUDIT_LOG_MAX_LIMIT, { error: `Must be at most ${AUDIT_LOG_MAX_LIMIT}` }),
      )
      .default(AUDIT_LOG_DEFAULT_LIMIT),
    cursor: single('Must be a single value')
      .transform((value, ctx) => {
        const cursor = decodeAuditLogCursor(value);
        if (cursor === null) {
          ctx.addIssue({ code: 'custom', message: 'Invalid cursor' });
          return z.NEVER;
        }
        return cursor;
      })
      .optional(),
  })
  .refine(
    (query) =>
      query.from === undefined ||
      query.to === undefined ||
      Date.parse(query.from) < Date.parse(query.to),
    { path: ['to'], message: 'Must be after the start' },
  )
  .refine(
    (query) =>
      query.category === undefined ||
      query.action === undefined ||
      categoryOfAction(query.action) === query.category,
    { path: ['action'], message: 'Isn’t in the chosen category' },
  );
export type AuditLogQuery = z.output<typeof auditLogQuerySchema>;

/* ─── Entries ───────────────────────────────────────────────────────────────── */

/** A person by their **current** name and email (as of the request, not of the event). */
export const auditPersonSchema = z.strictObject({
  userId: z.uuid(),
  currentName: z.string(),
  currentEmail: z.string(),
});
export type AuditPerson = z.infer<typeof auditPersonSchema>;

export const AUDIT_TARGET_TYPES = [
  'Organization',
  'Membership',
  'Invitation',
  'Team',
  'Tag',
  'Customer',
  'SlaPolicy',
] as const;

/**
 * What an entry is about. `label` is the target's current name where it still exists (a
 * member's, team's, tag's, customer's or policy's), else the name recorded with the event (a
 * deleted team or tag), else null.
 */
export const auditTargetSchema = z.strictObject({
  type: z.enum(AUDIT_TARGET_TYPES),
  id: z.string().min(1).max(64),
  label: z.string().nullable(),
});
export type AuditTarget = z.infer<typeof auditTargetSchema>;

const change = <T extends z.ZodType>(value: T) => z.strictObject({ from: value, to: value });
const minutesChange = z.strictObject({ from: z.int().nullable(), to: z.int() });
const targetMinutes = z.strictObject({ firstResponseMinutes: z.int(), resolutionMinutes: z.int() });
const targetChanges = z.strictObject({
  firstResponseMinutes: minutesChange.optional(),
  resolutionMinutes: minutesChange.optional(),
});
const priorityRecord = <T extends z.ZodType>(value: T) =>
  z.strictObject(
    Object.fromEntries(TICKET_PRIORITIES.map((p) => [p, value.optional()])) as Record<
      (typeof TICKET_PRIORITIES)[number],
      z.ZodOptional<T>
    >,
  );
const tagColor = z.string().nullable();
const memberRef = auditPersonSchema.nullable(); // null: that account no longer exists

/** Typed details per action; `unknown` for anything the viewer doesn't describe (no data). */
export const auditDetailsSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('organization.created') }),
  z.strictObject({
    type: z.literal('organization.updated'),
    name: change(z.string()).optional(),
    autoCloseEnabled: change(z.boolean()).optional(),
    autoCloseAfterMinutes: change(z.int()).optional(),
  }),
  z.strictObject({
    type: z.literal('organization.ownership_transferred'),
    previousOwner: memberRef,
    newOwner: memberRef,
    newOwnerPreviousRole: roleSchema,
    previousOwnerNewRole: roleSchema,
  }),
  z.strictObject({ type: z.literal('membership.role_changed'), from: roleSchema, to: roleSchema }),
  z.strictObject({ type: z.literal('membership.removed'), role: roleSchema }),
  z.strictObject({ type: z.literal('membership.left'), role: roleSchema }),
  z.strictObject({
    type: z.literal('invitation.created'),
    email: z.string(),
    role: roleSchema,
    expiresAt: z.iso.datetime(),
    replacedEarlierInvitation: z.boolean(),
  }),
  z.strictObject({
    type: z.literal('invitation.revoked'),
    email: z.string(),
    role: roleSchema,
    reason: z.enum(['inviter_removed', 'inviter_demoted', 'inviter_left']).nullable(),
  }),
  z.strictObject({
    type: z.literal('invitation.accepted'),
    email: z.string(),
    role: roleSchema,
    newAccount: z.boolean(),
  }),
  // Who tried is deliberately not part of the entry (the account isn't a member).
  z.strictObject({
    type: z.literal('invitation.accept_refused'),
    reason: z.literal('email_mismatch'),
  }),
  z.strictObject({ type: z.literal('team.created'), name: z.string() }),
  z.strictObject({ type: z.literal('team.renamed'), name: change(z.string()) }),
  z.strictObject({ type: z.literal('team.deleted'), name: z.string(), ticketCount: z.int() }),
  z.strictObject({ type: z.literal('team.member_added'), member: memberRef }),
  z.strictObject({ type: z.literal('team.member_removed'), member: memberRef }),
  z.strictObject({ type: z.literal('tag.created'), name: z.string(), color: tagColor }),
  z.strictObject({
    type: z.literal('tag.updated'),
    name: change(z.string()),
    color: change(tagColor),
  }),
  z.strictObject({ type: z.literal('tag.deleted'), name: z.string(), ticketCount: z.int() }),
  z.strictObject({
    type: z.literal('customer.updated'),
    name: change(z.string().nullable()),
    email: change(z.string()),
  }),
  z.strictObject({
    type: z.literal('sla_policy.created'),
    name: z.string(),
    targets: priorityRecord(targetMinutes),
  }),
  z.strictObject({ type: z.literal('sla_policy.updated'), targets: priorityRecord(targetChanges) }),
  z.strictObject({ type: z.literal('unknown') }),
]);
export type AuditDetails = z.infer<typeof auditDetailsSchema>;

/**
 * One entry. `actor` is who acted, by current name, or null when the account no longer exists
 * or is deliberately not shown (`invitation.accept_refused`). There is no IP address.
 */
export const auditEntrySchema = z.strictObject({
  id: z.uuid(),
  /** The recorded action (an unknown one is shown generically; see `details.type`). */
  action: z.string().min(1).max(100),
  category: auditCategorySchema.nullable(),
  createdAt: z.iso.datetime(),
  actor: auditPersonSchema.nullable(),
  target: auditTargetSchema.nullable(),
  details: auditDetailsSchema,
  /** For matching an entry with server logs; not secret. */
  requestId: z.string().nullable(),
});
export type AuditEntry = z.infer<typeof auditEntrySchema>;

export const auditLogResponseSchema = z.strictObject({
  data: z.array(auditEntrySchema).max(AUDIT_LOG_MAX_LIMIT),
  nextCursor: z.string().nullable(),
});
export type AuditLogResponse = z.infer<typeof auditLogResponseSchema>;
