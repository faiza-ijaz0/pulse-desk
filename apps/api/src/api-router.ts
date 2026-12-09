import type { Database } from '@pulsedesk/db';
import { Router } from 'express';
import type { Env } from './config/env.ts';
import { authenticate, requireTenant } from './http/middleware/authenticate.ts';
import {
  accountRateLimits,
  authRateLimits,
  passwordChangeRateLimits,
} from './http/middleware/rate-limit.ts';
import type { Clock } from './lib/clock.ts';
import type { JobsStatusReport } from './lib/jobs/background-jobs.ts';
import type { Logger } from './lib/logger.ts';
import { createAccountController } from './modules/account/account.controller.ts';
import { createAccountRepository } from './modules/account/account.repository.ts';
import { accountRoutes } from './modules/account/account.routes.ts';
import { createAccountService } from './modules/account/account.service.ts';
import { createAnalyticsController } from './modules/analytics/analytics.controller.ts';
import { createAnalyticsRepository } from './modules/analytics/analytics.repository.ts';
import { analyticsRoutes } from './modules/analytics/analytics.routes.ts';
import { createAnalyticsService } from './modules/analytics/analytics.service.ts';
import { createAuditLogController } from './modules/audit-log/audit-log.controller.ts';
import { createAuditLogRepository } from './modules/audit-log/audit-log.repository.ts';
import { auditLogRoutes } from './modules/audit-log/audit-log.routes.ts';
import { createAuditLogService } from './modules/audit-log/audit-log.service.ts';
import { createAuthController } from './modules/auth/auth.controller.ts';
import { createAuthRepository } from './modules/auth/auth.repository.ts';
import { authRoutes } from './modules/auth/auth.routes.ts';
import { createAuthService } from './modules/auth/auth.service.ts';
import { createConfirmPassword } from './modules/auth/reauthenticate.ts';
import { sessionCookieConfig } from './modules/auth/session-cookie.ts';
import { createCustomersController } from './modules/customers/customers.controller.ts';
import { createCustomersRepository } from './modules/customers/customers.repository.ts';
import { customersRoutes } from './modules/customers/customers.routes.ts';
import { createCustomersService } from './modules/customers/customers.service.ts';
import { createDashboardController } from './modules/dashboard/dashboard.controller.ts';
import { createDashboardRepository } from './modules/dashboard/dashboard.repository.ts';
import { dashboardRoutes } from './modules/dashboard/dashboard.routes.ts';
import { createDashboardService } from './modules/dashboard/dashboard.service.ts';
import { createInvitationsController } from './modules/invitations/invitations.controller.ts';
import { createInvitationsRepository } from './modules/invitations/invitations.repository.ts';
import { invitationsRoutes } from './modules/invitations/invitations.routes.ts';
import { createInvitationsService } from './modules/invitations/invitations.service.ts';
import { createMembersController } from './modules/members/members.controller.ts';
import { createMembersRepository } from './modules/members/members.repository.ts';
import { membersRoutes } from './modules/members/members.routes.ts';
import { createMembersService } from './modules/members/members.service.ts';
import { createOrganizationsController } from './modules/organizations/organizations.controller.ts';
import { createOrganizationsRepository } from './modules/organizations/organizations.repository.ts';
import { opsRoutes } from './modules/ops/ops.routes.ts';
import { organizationsRoutes } from './modules/organizations/organizations.routes.ts';
import { createOrganizationsService } from './modules/organizations/organizations.service.ts';
import { createSearchController } from './modules/search/search.controller.ts';
import { searchRoutes } from './modules/search/search.routes.ts';
import { createSearchService } from './modules/search/search.service.ts';
import { createSlaPoliciesController } from './modules/sla-policies/sla-policies.controller.ts';
import { createSlaPoliciesRepository } from './modules/sla-policies/sla-policies.repository.ts';
import { slaPoliciesRoutes } from './modules/sla-policies/sla-policies.routes.ts';
import { createSlaPoliciesService } from './modules/sla-policies/sla-policies.service.ts';
import { createTagsController } from './modules/tags/tags.controller.ts';
import { createTagsRepository } from './modules/tags/tags.repository.ts';
import { tagsRoutes } from './modules/tags/tags.routes.ts';
import { createTagsService } from './modules/tags/tags.service.ts';
import { createTeamsController } from './modules/teams/teams.controller.ts';
import { createTeamsRepository } from './modules/teams/teams.repository.ts';
import { teamsRoutes } from './modules/teams/teams.routes.ts';
import { createTeamsService } from './modules/teams/teams.service.ts';
import { createTicketsController } from './modules/tickets/tickets.controller.ts';
import { createTicketsRepository } from './modules/tickets/tickets.repository.ts';
import { ticketsRoutes } from './modules/tickets/tickets.routes.ts';
import { createTicketsService } from './modules/tickets/tickets.service.ts';

export type ApiRouterDependencies = {
  env: Env;
  db: Database;
  logger: Logger;
  clock: Clock;
  /** The background-job status report behind GET /ops/jobs (OPS_USER_IDS only). */
  jobsStatus?: () => Promise<JobsStatusReport>;
};

/**
 * Wires every feature module (routes → controller → service → repository) for `/api/v1`.
 * The session cookie is resolved once for all routes; tenant-scoped routes additionally
 * require a current membership in the session's active organization.
 */
export function createApiRouter({
  env,
  db,
  logger,
  clock,
  jobsStatus,
}: ApiRouterDependencies): Router {
  const cookie = sessionCookieConfig(env);
  const authService = createAuthService({
    repository: createAuthRepository(db),
    clock,
    logger,
    config: {
      sessionSecret: env.SESSION_SECRET,
      idleTimeoutMinutes: env.SESSION_IDLE_TIMEOUT_MINUTES,
      absoluteTimeoutDays: env.SESSION_ABSOLUTE_TIMEOUT_DAYS,
    },
  });
  const tenant = requireTenant(authService);

  // One set of limiters, so an invitation sign-up and a normal sign-up share their budget.
  const limits = authRateLimits(env.RATE_LIMIT_AUTH_PER_15_MINUTES);
  // Every check of the current password (password change, ownership transfer, organization
  // deletion) shares one failures budget, so a stolen session gets one set of guesses, not three.
  const passwordFailures = passwordChangeRateLimits(env.RATE_LIMIT_AUTH_PER_15_MINUTES);
  const accountRepository = createAccountRepository(db);
  const confirmPassword = createConfirmPassword(accountRepository);
  const membersService = createMembersService({
    repository: createMembersRepository(db),
    clock,
    confirmPassword,
  });

  const router = Router();
  router.use(authenticate(authService, cookie));
  router.use(authRoutes(createAuthController({ service: authService, cookie, clock }), limits));
  if (jobsStatus) router.use(opsRoutes({ allowedUserIds: env.OPS_USER_IDS, jobsStatus }));
  router.use(
    accountRoutes(
      createAccountController({
        service: createAccountService({
          repository: accountRepository,
          auth: authService,
          clock,
          logger,
          config: {
            idleTimeoutMinutes: env.SESSION_IDLE_TIMEOUT_MINUTES,
            sessionSecret: env.SESSION_SECRET,
          },
        }),
        cookie,
        clock,
      }),
      {
        writes: accountRateLimits(env.RATE_LIMIT_ACCOUNT_PER_15_MINUTES),
        passwordFailures,
      },
      { proxyDiagnosticUserIds: env.PROXY_DIAGNOSTIC_USER_IDS },
    ),
  );
  router.use(
    invitationsRoutes(
      createInvitationsController({
        service: createInvitationsService({
          repository: createInvitationsRepository(db),
          auth: authService,
          clock,
          logger,
          sessionSecret: env.SESSION_SECRET,
        }),
        cookie,
        clock,
      }),
      tenant,
      limits,
    ),
  );
  router.use(
    organizationsRoutes(
      createOrganizationsController({
        organizations: createOrganizationsService({
          repository: createOrganizationsRepository(db),
          confirmPassword,
          logger,
        }),
        members: membersService,
      }),
      tenant,
      passwordFailures,
    ),
  );
  router.use(
    slaPoliciesRoutes(
      createSlaPoliciesController(
        createSlaPoliciesService({ repository: createSlaPoliciesRepository(db) }),
      ),
      tenant,
    ),
  );
  router.use(membersRoutes(createMembersController(membersService), tenant));
  const ticketsRepository = createTicketsRepository(db);
  const customersRepository = createCustomersRepository(db);
  const customersService = createCustomersService({ repository: customersRepository });
  router.use(
    ticketsRoutes(
      createTicketsController(
        createTicketsService({ repository: ticketsRepository, logger, clock }),
      ),
      tenant,
    ),
  );
  router.use(customersRoutes(createCustomersController(customersService), tenant));
  router.use(
    teamsRoutes(
      createTeamsController(createTeamsService({ repository: createTeamsRepository(db), clock })),
      tenant,
    ),
  );
  router.use(
    tagsRoutes(
      createTagsController(createTagsService({ repository: createTagsRepository(db), clock })),
      tenant,
    ),
  );
  router.use(
    searchRoutes(
      createSearchController(
        createSearchService({
          tickets: ticketsRepository,
          customers: customersRepository,
          customerDtos: customersService,
          clock,
        }),
      ),
      tenant,
    ),
  );
  router.use(
    dashboardRoutes(
      createDashboardController(
        createDashboardService({ repository: createDashboardRepository(db), clock }),
      ),
      tenant,
    ),
  );
  router.use(
    analyticsRoutes(
      createAnalyticsController(
        createAnalyticsService({ repository: createAnalyticsRepository(db), clock }),
      ),
      tenant,
    ),
  );
  router.use(
    auditLogRoutes(
      createAuditLogController(createAuditLogService({ repository: createAuditLogRepository(db) })),
      tenant,
    ),
  );
  return router;
}
