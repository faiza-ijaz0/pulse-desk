import { randomUUID } from 'node:crypto';
import { problemDetailsSchema, type Role } from '@pulsedesk/shared';
import { Router, type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { setTenant, type TenantContext } from '../src/http/auth-context.ts';
import { ValidationError } from '../src/http/errors.ts';
import { passwordChangeRateLimits } from '../src/http/middleware/rate-limit.ts';
import { createLogger } from '../src/lib/logger.ts';
import { hashPassword } from '../src/modules/auth/password.ts';
import { createConfirmPassword } from '../src/modules/auth/reauthenticate.ts';
import type {
  MemberRow,
  MembersRepository,
  ScopedMembersRepository,
} from '../src/modules/members/members.repository.ts';
import { createMembersService } from '../src/modules/members/members.service.ts';
import { createOrganizationsController } from '../src/modules/organizations/organizations.controller.ts';
import type {
  DeleteOutcome,
  OrganizationsRepository,
} from '../src/modules/organizations/organizations.repository.ts';
import { organizationsRoutes } from '../src/modules/organizations/organizations.routes.ts';
import { createOrganizationsService } from '../src/modules/organizations/organizations.service.ts';
import { WEB_ORIGIN, buildTestApp, captureLogs } from './helpers.ts';

const ORG_ID = randomUUID();
const PASSWORD = 'the current password';
const passwordHash = hashPassword(PASSWORD);
const META = { requestId: 'req-1', ipAddress: '203.0.113.9', userAgent: undefined };

function tenantOf(userId: string, role: Role): TenantContext {
  return { organizationId: ORG_ID, userId, role, requestId: 'req-1' };
}

/* ─── An in-memory organization ─────────────────────────────────────────────── */

type Store = {
  members: Map<string, Role>;
  audits: { action: string; target: string; metadata: Record<string, string> }[];
  revoked: { inviter: string; reason: string }[];
  removed: string[];
  locks: string[][];
};

function fakeMembers(initial: Record<string, Role>) {
  const store: Store = {
    members: new Map(Object.entries(initial)),
    audits: [],
    revoked: [],
    removed: [],
    locks: [],
  };
  const row = (userId: string): MemberRow | null => {
    const role = store.members.get(userId);
    return role
      ? {
          userId,
          role,
          createdAt: new Date(0),
          user: { name: `User ${userId.slice(0, 4)}`, email: 'x@y.z' },
        }
      : null;
  };
  const scoped: ScopedMembersRepository = {
    find: (userId) => Promise.resolve(row(userId)),
    countOwners: () =>
      Promise.resolve([...store.members.values()].filter((r) => r === 'OWNER').length),
    countMembers: () => Promise.resolve(store.members.size),
    updateRole: (userId, role) => {
      store.members.set(userId, role);
      return Promise.resolve(row(userId)!);
    },
    remove: (userId) => {
      store.members.delete(userId);
      store.removed.push(userId);
      return Promise.resolve();
    },
    revokeInvitationsBy: (inviter, reason) => {
      store.revoked.push({ inviter, reason });
      return Promise.resolve(0);
    },
    audit: (action, target, metadata) => {
      store.audits.push({ action, target, metadata });
      return Promise.resolve();
    },
  };
  const withMembersLock: MembersRepository['withMembersLock'] = (_org, targets, fn) => {
    store.locks.push(targets.map((t) => t.userId));
    return fn(scoped);
  };
  const repository: MembersRepository = {
    withMembersLock,
    withMemberLock: (org, target, fn) => withMembersLock(org, [target], fn),
    list: () => Promise.resolve([...store.members.keys()].map((id) => row(id)!)),
  };
  return { repository, store };
}

const confirmPassword = createConfirmPassword({
  findPasswordHash: async (userId) => (userId === 'ghost' ? null : passwordHash),
});

/* ─── Re-authentication ─────────────────────────────────────────────────────── */

describe('createConfirmPassword', () => {
  it('accepts the current password', async () => {
    await expect(confirmPassword(randomUUID(), PASSWORD)).resolves.toBeUndefined();
  });

  it('refuses a wrong password with a 400 field error (never a 401)', async () => {
    const error = await confirmPassword(randomUUID(), 'not it').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).status).toBe(400);
    expect((error as ValidationError).fieldErrors).toEqual([
      { path: 'body.currentPassword', message: 'Incorrect password' },
    ]);
  });

  it('treats a user without a stored hash as signed out', async () => {
    await expect(confirmPassword('ghost', PASSWORD)).rejects.toMatchObject({ status: 401 });
  });
});

/* ─── Leave ─────────────────────────────────────────────────────────────────── */

describe('members service: leave', () => {
  const owner = randomUUID();
  const coOwner = randomUUID();
  const admin = randomUUID();
  const agent = randomUUID();

  it('lets any role leave, with the removal side effects and a membership.left audit', async () => {
    for (const [userId, role] of [
      [agent, 'AGENT'],
      [admin, 'ADMIN'],
    ] as const) {
      const { repository, store } = fakeMembers({
        [owner]: 'OWNER',
        [admin]: 'ADMIN',
        [agent]: 'AGENT',
      });
      await createMembersService({ repository }).leave(tenantOf(userId, role), META);
      expect(store.members.has(userId)).toBe(false);
      expect(store.removed).toEqual([userId]);
      expect(store.audits).toEqual([
        { action: 'membership.left', target: userId, metadata: { role } },
      ]);
      expect(store.revoked).toEqual([{ inviter: userId, reason: 'inviter_left' }]);
      // Only the leaver's own membership is locked; nothing comes from the request.
      expect(store.locks).toEqual([[userId]]);
    }
  });

  it('lets an owner leave while another owner remains', async () => {
    const { repository, store } = fakeMembers({ [owner]: 'OWNER', [coOwner]: 'OWNER' });
    await createMembersService({ repository }).leave(tenantOf(owner, 'OWNER'), META);
    expect([...store.members]).toEqual([[coOwner, 'OWNER']]);
  });

  it('refuses the last owner while others remain: transfer first (409 LAST_OWNER)', async () => {
    const { repository, store } = fakeMembers({ [owner]: 'OWNER', [agent]: 'AGENT' });
    await expect(
      createMembersService({ repository }).leave(tenantOf(owner, 'OWNER'), META),
    ).rejects.toMatchObject({
      status: 409,
      code: 'LAST_OWNER',
      detail: expect.stringMatching(/transfer ownership/i) as unknown,
    });
    expect(store.members.size).toBe(2);
    expect(store.audits).toEqual([]);
  });

  it('refuses the only member: delete the organization instead (409 LAST_OWNER)', async () => {
    const { repository, store } = fakeMembers({ [owner]: 'OWNER' });
    await expect(
      createMembersService({ repository }).leave(tenantOf(owner, 'OWNER'), META),
    ).rejects.toMatchObject({
      code: 'LAST_OWNER',
      detail: expect.stringMatching(/delete the organization/i) as unknown,
    });
    expect(store.members.size).toBe(1);
  });

  it('answers NO_ACTIVE_ORGANIZATION if the caller is no longer a member', async () => {
    const { repository } = fakeMembers({ [owner]: 'OWNER' });
    await expect(
      createMembersService({ repository }).leave(tenantOf(agent, 'AGENT'), META),
    ).rejects.toMatchObject({ code: 'NO_ACTIVE_ORGANIZATION' });
  });
});

/* ─── Transfer ownership ────────────────────────────────────────────────────── */

describe('members service: transferOwnership', () => {
  const owner = randomUUID();
  const admin = randomUUID();
  const agent = randomUUID();
  const service = (repository: MembersRepository) =>
    createMembersService({ repository, confirmPassword });

  it.each([
    ['an admin', 'ADMIN'],
    ['an agent', 'AGENT'],
  ] as const)('makes %s the owner and the caller an admin, audited once', async (_l, role) => {
    const target = role === 'ADMIN' ? admin : agent;
    const { repository, store } = fakeMembers({
      [owner]: 'OWNER',
      [admin]: 'ADMIN',
      [agent]: 'AGENT',
    });
    await service(repository).transferOwnership(
      tenantOf(owner, 'OWNER'),
      { userId: target, currentPassword: PASSWORD },
      META,
    );
    expect(store.members.get(target)).toBe('OWNER');
    expect(store.members.get(owner)).toBe('ADMIN');
    expect(store.audits).toEqual([
      {
        action: 'organization.ownership_transferred',
        target,
        metadata: {
          fromUserId: owner,
          toUserId: target,
          newOwnerPreviousRole: role,
          previousOwnerNewRole: 'ADMIN',
        },
      },
    ]);
    // Both memberships are locked in one transaction.
    expect(store.locks).toEqual([[owner, target]]);
    // Admins keep the right to invite: no invitations are revoked.
    expect(store.revoked).toEqual([]);
  });

  it('checks the password before taking any lock, and changes nothing when it is wrong', async () => {
    const { repository, store } = fakeMembers({ [owner]: 'OWNER', [agent]: 'AGENT' });
    await expect(
      service(repository).transferOwnership(
        tenantOf(owner, 'OWNER'),
        { userId: agent, currentPassword: 'wrong' },
        META,
      ),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    expect(store.locks).toEqual([]);
    expect(store.members.get(owner)).toBe('OWNER');
  });

  it('refuses the caller as the target (400), before any password check or lock', async () => {
    const { repository, store } = fakeMembers({ [owner]: 'OWNER' });
    const error = await service(repository)
      .transferOwnership(
        tenantOf(owner, 'OWNER'),
        { userId: owner, currentPassword: 'wrong' },
        META,
      )
      .catch((e: unknown) => e);
    expect(error).toMatchObject({
      status: 400,
      fieldErrors: [{ path: 'body.userId', message: expect.any(String) as unknown }],
    });
    expect(store.locks).toEqual([]);
  });

  it('answers 404 for a user who isn’t a member of this organization', async () => {
    const { repository, store } = fakeMembers({ [owner]: 'OWNER' });
    await expect(
      service(repository).transferOwnership(
        tenantOf(owner, 'OWNER'),
        { userId: randomUUID(), currentPassword: PASSWORD },
        META,
      ),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(store.members.get(owner)).toBe('OWNER');
  });

  it('answers 409 for a target who is already an owner', async () => {
    const coOwner = randomUUID();
    const { repository, store } = fakeMembers({ [owner]: 'OWNER', [coOwner]: 'OWNER' });
    await expect(
      service(repository).transferOwnership(
        tenantOf(owner, 'OWNER'),
        { userId: coOwner, currentPassword: PASSWORD },
        META,
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
    expect(store.members.get(owner)).toBe('OWNER');
  });

  it('re-checks the caller’s role under the lock (demoted meanwhile → 403)', async () => {
    // The request was authorized as OWNER, but the stored role is ADMIN by now.
    const { repository, store } = fakeMembers({ [owner]: 'ADMIN', [agent]: 'AGENT' });
    await expect(
      service(repository).transferOwnership(
        tenantOf(owner, 'OWNER'),
        { userId: agent, currentPassword: PASSWORD },
        META,
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(store.members.get(agent)).toBe('AGENT');
  });
});

/* ─── Delete ────────────────────────────────────────────────────────────────── */

function fakeOrganizations(outcome: DeleteOutcome) {
  const calls: unknown[] = [];
  const repository = {
    findById: () => Promise.resolve(null),
    update: () => Promise.reject(new Error('unused')),
    delete: (input: unknown) => {
      calls.push(input);
      return Promise.resolve(outcome);
    },
  } as unknown as OrganizationsRepository;
  return { repository, calls };
}

describe('organizations service: delete', () => {
  const owner = randomUUID();
  const deleted: DeleteOutcome = {
    kind: 'deleted',
    slug: 'acme-1a2b3c',
    counts: { members: 3, tickets: 12, customers: 5 },
  };

  function serviceWith(outcome: DeleteOutcome) {
    const logs = captureLogs();
    const logger = createLogger({ level: 'info', version: 'test', destination: logs.stream });
    const { repository, calls } = fakeOrganizations(outcome);
    return {
      service: createOrganizationsService({ repository, confirmPassword, logger }),
      calls,
      logs,
    };
  }

  it('deletes with the session’s organization and logs a structured security event', async () => {
    const { service, calls, logs } = serviceWith(deleted);
    await service.delete(
      tenantOf(owner, 'OWNER'),
      { confirmationName: 'Acme', currentPassword: PASSWORD },
      META,
    );
    expect(calls).toEqual([
      { organizationId: ORG_ID, actorUserId: owner, confirmationName: 'Acme', requestId: 'req-1' },
    ]);
    expect(logs.lines.filter((l) => l.event)).toEqual([
      expect.objectContaining({
        event: 'organization.deleted',
        organizationId: ORG_ID,
        slug: 'acme-1a2b3c',
        actorUserId: owner,
        requestId: 'req-1',
        members: 3,
        tickets: 12,
        customers: 5,
      }),
    ]);
    expect(logs.text()).not.toContain(PASSWORD);
    // Client IPs never reach log lines (the audit trail keeps them in the database).
    expect(logs.text()).not.toContain(META.ipAddress);
  });

  it('checks the password before touching the database', async () => {
    const { service, calls } = serviceWith(deleted);
    await expect(
      service.delete(
        tenantOf(owner, 'OWNER'),
        { confirmationName: 'Acme', currentPassword: 'x' },
        META,
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(calls).toEqual([]);
  });

  it.each([
    ['name_mismatch', 400, 'VALIDATION_FAILED'],
    ['not_owner', 403, 'FORBIDDEN'],
    ['gone', 403, 'NO_ACTIVE_ORGANIZATION'],
  ] as const)('maps %s to %i %s and logs nothing', async (kind, status, code) => {
    const { service, logs } = serviceWith({ kind });
    await expect(
      service.delete(
        tenantOf(owner, 'OWNER'),
        { confirmationName: 'Acme', currentPassword: PASSWORD },
        META,
      ),
    ).rejects.toMatchObject({ status, code });
    expect(logs.lines.filter((l) => l.event)).toEqual([]);
  });

  it('reports a name mismatch on the confirmationName field', async () => {
    const { service } = serviceWith({ kind: 'name_mismatch' });
    const error = await service
      .delete(
        tenantOf(owner, 'OWNER'),
        { confirmationName: 'acme', currentPassword: PASSWORD },
        META,
      )
      .catch((e: unknown) => e);
    expect((error as ValidationError).fieldErrors).toEqual([
      { path: 'body.confirmationName', message: 'That isn’t the organization’s name' },
    ]);
  });
});

describe('organizations service: update', () => {
  it('answers NO_ACTIVE_ORGANIZATION when the organization was deleted meanwhile', async () => {
    const repository = {
      findById: () => Promise.resolve(null),
      // What the repository returns when its row lock finds no organization.
      update: () => Promise.resolve(null),
      delete: () => Promise.reject(new Error('unused')),
    } as unknown as OrganizationsRepository;
    const service = createOrganizationsService({ repository });
    await expect(
      service.update(tenantOf(randomUUID(), 'ADMIN'), { name: 'Renamed' }, META),
    ).rejects.toMatchObject({ status: 403, code: 'NO_ACTIVE_ORGANIZATION' });
  });
});

/* ─── HTTP layer ────────────────────────────────────────────────────────────── */

function httpSetup(role: Role, options: { failureLimit?: number } = {}) {
  const owner = randomUUID();
  const self = role === 'OWNER' ? owner : randomUUID();
  const agent = randomUUID();
  const { repository, store } = fakeMembers({
    [owner]: 'OWNER',
    ...(self !== owner && { [self]: role }),
    [agent]: 'AGENT',
  });
  const { repository: orgRepository, calls: deletes } = fakeOrganizations({
    kind: 'deleted',
    slug: 's',
    counts: { members: 1, tickets: 0, customers: 0 },
  });
  const logger = createLogger({
    level: 'silent',
    version: 'test',
    destination: captureLogs().stream,
  });
  const controller = createOrganizationsController({
    organizations: createOrganizationsService({
      repository: orgRepository,
      confirmPassword,
      logger,
    }),
    members: createMembersService({ repository, confirmPassword }),
  });
  // Stands in for requireTenant: the tenant comes from "the session", never the request.
  const fakeTenant: RequestHandler = (req, _res, next) => {
    setTenant(req, tenantOf(self, role));
    next();
  };
  const router = Router();
  router.use(
    organizationsRoutes(
      controller,
      fakeTenant,
      passwordChangeRateLimits(options.failureLimit ?? 1000),
    ),
  );
  const { app } = buildTestApp({ apiRouter: router });
  const send = (method: 'post' | 'delete', path: string, body?: object) => {
    const req = request(app)[method](`/api/v1${path}`).set('Origin', WEB_ORIGIN);
    return body === undefined ? req : req.send(body);
  };
  return { app, send, store, deletes, self, agent };
}

function expectProblem(res: request.Response, status: number, code: string) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect(problemDetailsSchema.parse(res.body).code).toBe(code);
}

describe('organization lifecycle routes', () => {
  it('let every role leave (204)', async () => {
    for (const role of ['ADMIN', 'AGENT'] as const) {
      const { send, store, self } = httpSetup(role);
      await send('post', '/organization/leave').expect(204);
      expect(store.members.has(self)).toBe(false);
    }
  });

  it('ignore anything in a leave body: only the session decides who leaves', async () => {
    const { send, store, agent, self } = httpSetup('ADMIN');
    await send('post', '/organization/leave', {
      userId: agent,
      organizationId: randomUUID(),
    }).expect(204);
    expect(store.members.has(agent)).toBe(true);
    expect(store.members.has(self)).toBe(false);
  });

  it('allow transfer and delete to owners only (403 for admins and agents)', async () => {
    for (const role of ['ADMIN', 'AGENT'] as const) {
      const { send, store, deletes, agent } = httpSetup(role);
      expectProblem(
        await send('post', '/organization/transfer-ownership', {
          userId: agent,
          currentPassword: PASSWORD,
        }),
        403,
        'FORBIDDEN',
      );
      expectProblem(
        await send('delete', '/organization', {
          confirmationName: 'Acme',
          currentPassword: PASSWORD,
        }),
        403,
        'FORBIDDEN',
      );
      expect(store.audits).toEqual([]);
      expect(deletes).toEqual([]);
    }
  });

  it('transfer and delete for an owner (204)', async () => {
    const { send, store, deletes, agent, self } = httpSetup('OWNER');
    await send('post', '/organization/transfer-ownership', {
      userId: agent,
      currentPassword: PASSWORD,
    }).expect(204);
    expect(store.members.get(agent)).toBe('OWNER');
    expect(store.members.get(self)).toBe('ADMIN');

    const second = httpSetup('OWNER');
    await second
      .send('delete', '/organization', { confirmationName: ' Acme ', currentPassword: PASSWORD })
      .expect(204);
    expect(second.deletes).toEqual([
      {
        organizationId: ORG_ID,
        actorUserId: second.self,
        confirmationName: 'Acme',
        requestId: 'req-1',
      },
    ]);
    expect(deletes).toEqual([]);
  });

  it('refuse malformed or over-specified bodies with 400', async () => {
    const { send, store, deletes, agent } = httpSetup('OWNER');
    for (const body of [
      {},
      { userId: 'nope', currentPassword: PASSWORD },
      { userId: agent },
      { userId: agent, currentPassword: PASSWORD, organizationId: randomUUID() },
    ]) {
      expectProblem(
        await send('post', '/organization/transfer-ownership', body),
        400,
        'VALIDATION_FAILED',
      );
    }
    for (const body of [
      {},
      { confirmationName: 'Acme' },
      { confirmationName: '  ', currentPassword: PASSWORD },
      { confirmationName: 'Acme', currentPassword: PASSWORD, organizationId: randomUUID() },
    ]) {
      expectProblem(await send('delete', '/organization', body), 400, 'VALIDATION_FAILED');
    }
    expect(store.audits).toEqual([]);
    expect(deletes).toEqual([]);
  });

  it('refuse every lifecycle write without the web app’s Origin (CSRF)', async () => {
    const { app, store, deletes, agent } = httpSetup('OWNER');
    for (const [method, path, body] of [
      ['post', '/organization/leave', undefined],
      ['post', '/organization/transfer-ownership', { userId: agent, currentPassword: PASSWORD }],
      ['delete', '/organization', { confirmationName: 'Acme', currentPassword: PASSWORD }],
    ] as const) {
      const req = request(app)[method](`/api/v1${path}`).set('Origin', 'https://evil.example');
      expectProblem(await (body ? req.send(body) : req), 403, 'CSRF_ORIGIN_MISMATCH');
    }
    expect(store.members.size).toBe(2);
    expect(deletes).toEqual([]);
  });

  it('limit failed password confirmations across transfer and delete together', async () => {
    const { send, deletes, agent } = httpSetup('OWNER', { failureLimit: 2 });
    await send('post', '/organization/transfer-ownership', {
      userId: agent,
      currentPassword: 'x',
    }).expect(400);
    await send('delete', '/organization', {
      confirmationName: 'Acme',
      currentPassword: 'y',
    }).expect(400);
    // The budget is shared: even the right password is refused now.
    expectProblem(
      await send('delete', '/organization', {
        confirmationName: 'Acme',
        currentPassword: PASSWORD,
      }),
      429,
      'RATE_LIMITED',
    );
    expect(deletes).toEqual([]);
  });
});
