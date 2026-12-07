import type {
  DeleteOrganizationRequest,
  Organization,
  UpdateOrganizationRequest,
} from '@pulsedesk/shared';
import type { RequestMeta, TenantContext } from '../../http/auth-context.ts';
import {
  ForbiddenError,
  NoActiveOrganizationError,
  NotFoundError,
  ValidationError,
} from '../../http/errors.ts';
import type { Logger } from '../../lib/logger.ts';
import type { ConfirmPassword } from '../auth/reauthenticate.ts';
import type { OrganizationsRepository } from './organizations.repository.ts';

type OrganizationRow = {
  id: string;
  name: string;
  slug: string;
  createdAt: Date;
  autoCloseEnabled: boolean;
  autoCloseAfterMinutes: number;
};

function toDto(row: OrganizationRow): Organization {
  return { ...row, createdAt: row.createdAt.toISOString() };
}

/** Operates only on the tenant's own organization; there is no organization ID to tamper with. */
export function createOrganizationsService({
  repository,
  confirmPassword,
  logger,
}: {
  repository: OrganizationsRepository;
  /** Re-authentication and the security log for deletion; required where that route is mounted. */
  confirmPassword?: ConfirmPassword;
  logger?: Logger;
}) {
  return {
    async getCurrent(tenant: TenantContext): Promise<Organization> {
      const organization = await repository.findById(tenant.organizationId);
      if (!organization) throw new NotFoundError('Organization');
      return toDto(organization);
    },

    async update(
      tenant: TenantContext,
      input: UpdateOrganizationRequest,
      meta: RequestMeta,
    ): Promise<Organization> {
      const organization = await repository.update(tenant.organizationId, input, {
        actorUserId: tenant.userId,
        ipAddress: meta.ipAddress,
        requestId: tenant.requestId,
      });
      if (!organization) throw new NoActiveOrganizationError();
      return toDto(organization);
    },

    /**
     * Deletes the active organization and all of its data (hard delete through the schema's
     * cascades). Owners only; the current password and the organization's exact name confirm
     * it. Its audit entries go with it, so the lasting records are an append-only
     * OrganizationDeletion row and a structured security log line
     * (`event: 'organization.deleted'`). Members' sessions stay valid; their next tenant
     * request reports NO_ACTIVE_ORGANIZATION, as after a removal.
     */
    async delete(
      tenant: TenantContext,
      input: DeleteOrganizationRequest,
      // Unused since IPs left security logs; kept so every write takes the same arguments.
      _meta: RequestMeta,
    ): Promise<void> {
      if (!confirmPassword || !logger) throw new Error('delete() needs confirmPassword and logger');
      // Argon2 is slow: verify before taking any lock.
      await confirmPassword(tenant.userId, input.currentPassword);

      const outcome = await repository.delete({
        organizationId: tenant.organizationId,
        actorUserId: tenant.userId,
        confirmationName: input.confirmationName,
        requestId: tenant.requestId,
      });
      switch (outcome.kind) {
        case 'gone':
          throw new NoActiveOrganizationError();
        case 'not_owner':
          throw new ForbiddenError('Only an owner can delete the organization.');
        case 'name_mismatch':
          throw new ValidationError([
            { path: 'body.confirmationName', message: 'That isn’t the organization’s name' },
          ]);
        case 'deleted':
          logger.warn(
            {
              event: 'organization.deleted',
              organizationId: tenant.organizationId,
              slug: outcome.slug,
              actorUserId: tenant.userId,
              requestId: tenant.requestId,
              ...outcome.counts,
            },
            'Organization deleted',
          );
      }
    },
  };
}

export type OrganizationsService = ReturnType<typeof createOrganizationsService>;
