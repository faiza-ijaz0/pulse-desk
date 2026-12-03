import { z } from 'zod';
import { currentPasswordSchema } from './account.ts';
import { organizationNameSchema } from './auth.ts';
import { roleSchema } from './roles.ts';

// Contracts for the active organization and its members. The organization is always the
// session's active one; its ID never appears in these URLs (docs/conventions.md).

/**
 * Solved tickets close automatically this long after both their solve and their last update
 * (docs/architecture/data-model.md, "Auto-close"). The bounds match
 * Organization_autoCloseAfterMinutes_check: 1 minute to 1 year.
 */
export const AUTO_CLOSE_MIN_MINUTES = 1;
export const AUTO_CLOSE_MAX_MINUTES = 365 * 24 * 60;

export const autoCloseAfterMinutesSchema = z
  .int({ error: 'Must be a whole number of minutes' })
  .min(AUTO_CLOSE_MIN_MINUTES, { error: 'Must be at least 1 minute' })
  .max(AUTO_CLOSE_MAX_MINUTES, { error: 'Must be at most 365 days' });

export const organizationSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  slug: z.string(),
  createdAt: z.iso.datetime(),
  autoCloseEnabled: z.boolean(),
  autoCloseAfterMinutes: autoCloseAfterMinutesSchema,
});
export type Organization = z.infer<typeof organizationSchema>;

/** Any subset of the organization's settings; an empty change is refused. */
export const updateOrganizationRequestSchema = z
  .object({
    name: organizationNameSchema.optional(),
    autoCloseEnabled: z.boolean({ error: 'Must be true or false' }).optional(),
    autoCloseAfterMinutes: autoCloseAfterMinutesSchema.optional(),
  })
  .refine((input) => Object.values(input).some((value) => value !== undefined), {
    error: 'Change at least one setting',
  });
export type UpdateOrganizationRequest = z.infer<typeof updateOrganizationRequestSchema>;

export const memberSchema = z.object({
  userId: z.uuid(),
  name: z.string(),
  email: z.string(),
  role: roleSchema,
  joinedAt: z.iso.datetime(),
});
export type Member = z.infer<typeof memberSchema>;

export const memberListResponseSchema = z.object({ data: z.array(memberSchema) });
export type MemberListResponse = z.infer<typeof memberListResponseSchema>;

export const memberParamsSchema = z.object({
  userId: z.uuid({ error: 'Must be a valid user ID' }),
});

export const changeMemberRoleRequestSchema = z.object({ role: roleSchema });
export type ChangeMemberRoleRequest = z.infer<typeof changeMemberRoleRequestSchema>;

/* ─── Organization lifecycle ────────────────────────────────────────────────── */
// `POST /organization/leave` has no body: who leaves, and which organization, come from the
// session. The two requests below are strict, so a body naming an organization (or anything
// else) is refused rather than ignored.

/**
 * `POST /organization/transfer-ownership`: an owner makes another member of the active
 * organization (an admin or agent) the owner and becomes an admin. `userId` names the
 * target only; it is checked against the session's organization, never used to authorize.
 */
export const transferOwnershipRequestSchema = z.strictObject({
  userId: z.uuid({ error: 'Choose a member' }),
  currentPassword: currentPasswordSchema(),
});
export type TransferOwnershipRequest = z.infer<typeof transferOwnershipRequestSchema>;

/**
 * `DELETE /organization`: deletes the active organization and all of its data. The name must
 * be typed exactly as it is now (surrounding spaces ignored, case kept); the API compares it
 * with the stored name under the deletion lock.
 */
export const deleteOrganizationRequestSchema = z.strictObject({
  confirmationName: z
    .string({ error: 'Type the organization’s name to confirm' })
    .trim()
    .min(1, 'Type the organization’s name to confirm')
    .max(200, 'That isn’t the organization’s name'),
  currentPassword: currentPasswordSchema(),
});
export type DeleteOrganizationRequest = z.infer<typeof deleteOrganizationRequestSchema>;
