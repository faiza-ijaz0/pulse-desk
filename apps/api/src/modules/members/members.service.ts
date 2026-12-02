import {
  hasPermission,
  type Member,
  type Role,
  type TransferOwnershipRequest,
} from '@pulsedesk/shared';
import type { RequestMeta, TenantContext } from '../../http/auth-context.ts';
import { systemClock, type Clock } from '../../lib/clock.ts';
import {
  ConflictError,
  ForbiddenError,
  LAST_OWNER_LEAVING,
  LastOwnerError,
  NoActiveOrganizationError,
  NotFoundError,
  ONLY_MEMBER_LEAVING,
  ValidationError,
} from '../../http/errors.ts';
import type { ConfirmPassword } from '../auth/reauthenticate.ts';
import type {
  MemberRow,
  MembersRepository,
  ScopedMembersRepository,
} from './members.repository.ts';
import { assertCanChangeRole, assertCanRemove } from './members.policy.ts';

function toDto(row: MemberRow): Member {
  return {
    userId: row.userId,
    name: row.user.name,
    email: row.user.email,
    role: row.role,
    joinedAt: row.createdAt.toISOString(),
  };
}

/**
 * The actor's role as of now, read under the organization lock. The role resolved at the
 * start of the request may be stale if a concurrent request just demoted or removed them.
 */
async function lockedActor(
  members: ScopedMembersRepository,
  tenant: TenantContext,
): Promise<TenantContext> {
  const actor = await members.find(tenant.userId);
  if (!actor) throw new NoActiveOrganizationError();
  return { ...tenant, role: actor.role };
}

/**
 * Members of the caller's active organization. A user ID from another organization is
 * simply not found here (404), never a 403, so its existence isn't revealed.
 */
export function createMembersService({
  repository,
  clock = systemClock,
  confirmPassword,
}: {
  repository: MembersRepository;
  clock?: Clock;
  /** Re-authentication for ownership transfer; required wherever that route is mounted. */
  confirmPassword?: ConfirmPassword;
}) {
  const auditOf = (tenant: TenantContext, meta: RequestMeta) => ({
    actorUserId: tenant.userId,
    ipAddress: meta.ipAddress,
    requestId: tenant.requestId,
  });

  return {
    async list(tenant: TenantContext): Promise<Member[]> {
      return (await repository.list(tenant.organizationId)).map(toDto);
    },

    changeRole(
      tenant: TenantContext,
      targetUserId: string,
      role: Role,
      meta: RequestMeta,
    ): Promise<Member> {
      return repository.withMemberLock(
        tenant.organizationId,
        { userId: targetUserId, mode: 'no key update' },
        async (members) => {
          const actor = await lockedActor(members, tenant);
          const target = await members.find(targetUserId);
          if (!target) throw new NotFoundError('Member');
          assertCanChangeRole(actor, target.role, role);
          if (target.role === role) return toDto(target);
          if (target.role === 'OWNER' && (await members.countOwners()) <= 1) {
            throw new LastOwnerError();
          }

          const updated = await members.updateRole(targetUserId, role);
          const audit = {
            actorUserId: tenant.userId,
            ipAddress: meta.ipAddress,
            requestId: tenant.requestId,
          };
          await members.audit(
            'membership.role_changed',
            targetUserId,
            { from: target.role, to: role },
            audit,
          );
          // Losing the right to invite ends the invitations they sent (Owner → Admin keeps it).
          if (
            hasPermission(target.role, 'member:invite') &&
            !hasPermission(role, 'member:invite')
          ) {
            await members.revokeInvitationsBy(targetUserId, 'inviter_demoted', clock.now(), audit);
          }
          return toDto(updated);
        },
      );
    },

    remove(tenant: TenantContext, targetUserId: string, meta: RequestMeta): Promise<void> {
      return repository.withMemberLock(
        tenant.organizationId,
        { userId: targetUserId, mode: 'update' },
        async (members) => {
          const actor = await lockedActor(members, tenant);
          const target = await members.find(targetUserId);
          if (!target) throw new NotFoundError('Member');
          assertCanRemove(actor, target.role);
          if (target.role === 'OWNER' && (await members.countOwners()) <= 1) {
            throw new LastOwnerError();
          }

          const now = clock.now();
          const audit = {
            actorUserId: tenant.userId,
            ipAddress: meta.ipAddress,
            requestId: tenant.requestId,
          };
          await members.remove(targetUserId, tenant.userId, now);
          await members.audit('membership.removed', targetUserId, { role: target.role }, audit);
          await members.revokeInvitationsBy(targetUserId, 'inviter_removed', now, audit);
        },
      );
    },

    /**
     * The caller leaves the active organization (any role). Same effects as being removed:
     * their tickets are unassigned (with timeline events), team memberships go with the
     * membership, and the invitations they sent are revoked. An organization never ends up
     * without an owner: the last owner must transfer ownership first, and the only member
     * must delete the organization instead. Their sessions are untouched; the next tenant
     * request reports NO_ACTIVE_ORGANIZATION so they pick another organization.
     */
    leave(tenant: TenantContext, meta: RequestMeta): Promise<void> {
      return repository.withMemberLock(
        tenant.organizationId,
        { userId: tenant.userId, mode: 'update' },
        async (members) => {
          const self = await members.find(tenant.userId);
          if (!self) throw new NoActiveOrganizationError();
          if (self.role === 'OWNER' && (await members.countOwners()) <= 1) {
            throw new LastOwnerError(
              (await members.countMembers()) <= 1 ? ONLY_MEMBER_LEAVING : LAST_OWNER_LEAVING,
            );
          }
          const now = clock.now();
          const audit = auditOf(tenant, meta);
          await members.remove(tenant.userId, tenant.userId, now);
          await members.audit('membership.left', tenant.userId, { role: self.role }, audit);
          await members.revokeInvitationsBy(tenant.userId, 'inviter_left', now, audit);
        },
      );
    },

    /**
     * An owner hands ownership to another member of the active organization (an admin or
     * agent): the target becomes OWNER and the caller becomes ADMIN, in one transaction
     * holding both membership rows and then the organization row. The target's ID comes
     * from the body but is only ever looked up inside the session's organization, so another
     * organization's user is simply not found (404). Admins keep the right to invite, so the
     * caller's invitations stay valid.
     */
    async transferOwnership(
      tenant: TenantContext,
      input: TransferOwnershipRequest,
      meta: RequestMeta,
    ): Promise<void> {
      if (input.userId === tenant.userId) {
        throw new ValidationError([
          { path: 'body.userId', message: 'Choose another member of this organization' },
        ]);
      }
      if (!confirmPassword) throw new Error('transferOwnership() needs confirmPassword');
      // Argon2 is slow: verify before taking any lock.
      await confirmPassword(tenant.userId, input.currentPassword);

      await repository.withMembersLock(
        tenant.organizationId,
        [
          { userId: tenant.userId, mode: 'no key update' },
          { userId: input.userId, mode: 'no key update' },
        ],
        async (members) => {
          // Re-read under the lock: a concurrent demotion or transfer may have changed it.
          const actor = await lockedActor(members, tenant);
          if (actor.role !== 'OWNER') {
            throw new ForbiddenError('Only an owner can transfer ownership.');
          }
          const target = await members.find(input.userId);
          if (!target) throw new NotFoundError('Member');
          if (target.role === 'OWNER') {
            throw new ConflictError(`${target.user.name} is already an owner.`);
          }
          await members.updateRole(input.userId, 'OWNER');
          await members.updateRole(tenant.userId, 'ADMIN');
          await members.audit(
            'organization.ownership_transferred',
            input.userId,
            {
              fromUserId: tenant.userId,
              toUserId: input.userId,
              newOwnerPreviousRole: target.role,
              previousOwnerNewRole: 'ADMIN',
            },
            auditOf(tenant, meta),
          );
        },
      );
    },
  };
}

export type MembersService = ReturnType<typeof createMembersService>;
