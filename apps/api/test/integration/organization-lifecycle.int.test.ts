import { randomBytes } from 'node:crypto';
import { authSessionSchema, problemDetailsSchema } from '@pulsedesk/shared';
import supertest, { type Response } from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { describeLoggedError } from '../db-error-diagnostics.ts';
import {
  addMember,
  type AppDatabase,
  type Browser,
  buildIntegrationApp,
  cleanupTestData,
  createAppTestDb,
  createFixtureTestDb,
  type FixtureDatabase,
  PASSWORD,
  type RegisteredOwner,
  registerOwner,
  signIn,
} from './helpers.ts';

let db: FixtureDatabase;
let appDb: AppDatabase;
let built: ReturnType<typeof buildIntegrationApp>;

beforeAll(() => {
  db = createFixtureTestDb();
  appDb = createAppTestDb();
  built = buildIntegrationApp(appDb);
});

afterAll(async () => {
  await cleanupTestData(db);
  await db.$disconnect();
  await appDb.$disconnect();
});

function code(res: Response): string {
  return problemDetailsSchema.parse(res.body).code;
}

/** A member signed in through the real endpoint, active in `organizationId`. */
async function member(org: RegisteredOwner, role: 'OWNER' | 'ADMIN' | 'AGENT', label: string) {
  const { userId, email } = await addMember(db, org.organizationId, role, label);
  const client = await signIn(built.app, email);
  // Sign-in activates the oldest membership: this one, for a member created here.
  return { userId, email, client };
}

async function roleOf(organizationId: string, userId: string) {
  const row = await db.membership.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: { role: true },
  });
  return row?.role ?? null;
}

async function activeOrganizationOf(client: Browser) {
  const res = await client.get('/api/v1/auth/session').expect(200);
  return authSessionSchema.parse(res.body).activeOrganization;
}

/**
 * Never a 500; on failure the message carries the server's logged error code for that request
 * and, for a database error, its SQLSTATE and masked message (test/db-error-diagnostics.ts).
 */
function NO_500(res: Response) {
  const requestId = (res.body as { requestId?: unknown }).requestId;
  const logged = built.logs.lines.find(
    (line) => line.requestId === requestId && 'errorCode' in line,
  );
  expect(res.status, `${JSON.stringify(res.body)} ${describeLoggedError(logged)}`).toBeLessThan(
    500,
  );
}

/* ─── Leave ─────────────────────────────────────────────────────────────────── */

describe('POST /organization/leave', () => {
  it('lets an agent leave: membership gone, tickets unassigned with events, audited', async () => {
    const org = await registerOwner(built.app, 'leave-agent');
    const agent = await member(org, 'AGENT', 'leave-agent-a');
    const customer = await db.customer.create({
      data: { organizationId: org.organizationId, email: 'c-leave@example.com' },
    });
    const ticket = await db.ticket.create({
      data: {
        organizationId: org.organizationId,
        number: 1,
        subject: 'Assigned to the leaver',
        customerId: customer.id,
        assigneeUserId: agent.userId,
      },
    });

    await agent.client.post('/api/v1/organization/leave').expect(204);

    expect(await roleOf(org.organizationId, agent.userId)).toBeNull();
    const after = await db.ticket.findUniqueOrThrow({
      where: { organizationId_id: { organizationId: org.organizationId, id: ticket.id } },
    });
    expect(after.assigneeUserId).toBeNull();
    const events = await db.ticketEvent.findMany({
      where: { organizationId: org.organizationId, ticketId: ticket.id, type: 'ASSIGNED' },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toEqual({ fromUserId: agent.userId, toUserId: null });
    const audit = await db.auditLog.findMany({
      where: { organizationId: org.organizationId, action: 'membership.left' },
    });
    expect(audit).toMatchObject([{ actorUserId: agent.userId, targetId: agent.userId }]);

    // Still signed in, but no longer in that organization.
    expect(await activeOrganizationOf(agent.client)).toBeNull();
    const tenantRead = await agent.client.get('/api/v1/organization');
    expect(tenantRead.status).toBe(403);
    expect(code(tenantRead)).toBe('NO_ACTIVE_ORGANIZATION');
  });

  it('revokes the invitations an admin sent when they leave', async () => {
    const org = await registerOwner(built.app, 'leave-admin');
    const admin = await member(org, 'ADMIN', 'leave-admin-a');
    await admin.client
      .post('/api/v1/invitations', { email: 'invitee-leave@example.com', role: 'AGENT' })
      .expect(201);
    await admin.client.post('/api/v1/organization/leave').expect(204);
    const invitations = await db.invitation.findMany({
      where: { organizationId: org.organizationId, invitedByUserId: admin.userId },
    });
    expect(invitations).toHaveLength(1);
    expect(invitations[0]?.revokedAt).not.toBeNull();
    const audit = await db.auditLog.findMany({
      where: { organizationId: org.organizationId, action: 'invitation.revoked' },
    });
    expect(audit[0]?.metadata).toMatchObject({ reason: 'inviter_left' });
  });

  it('keeps the user’s other organizations: they can switch and carry on', async () => {
    const home = await registerOwner(built.app, 'leave-home');
    const other = await registerOwner(built.app, 'leave-other');
    await db.membership.create({
      data: { organizationId: other.organizationId, userId: home.userId, role: 'AGENT' },
    });
    // The home organization's owner leaves the other organization.
    await home.client
      .post('/api/v1/auth/active-organization', { organizationId: other.organizationId })
      .expect(200);
    await home.client.post('/api/v1/organization/leave').expect(204);
    expect(await roleOf(other.organizationId, home.userId)).toBeNull();
    expect(await roleOf(home.organizationId, home.userId)).toBe('OWNER');
    await home.client
      .post('/api/v1/auth/active-organization', { organizationId: home.organizationId })
      .expect(200);
    await home.client.get('/api/v1/organization').expect(200);
  });

  it('acts only on the session’s organization, whatever the body says', async () => {
    const org = await registerOwner(built.app, 'leave-body');
    const victimOrg = await registerOwner(built.app, 'leave-body-victim');
    const agent = await member(org, 'AGENT', 'leave-body-a');
    await agent.client
      .post('/api/v1/organization/leave', {
        organizationId: victimOrg.organizationId,
        userId: victimOrg.userId,
      })
      .expect(204);
    expect(await roleOf(org.organizationId, agent.userId)).toBeNull();
    expect(await roleOf(victimOrg.organizationId, victimOrg.userId)).toBe('OWNER');
  });

  it('lets an owner leave while another owner remains', async () => {
    const org = await registerOwner(built.app, 'leave-coowner');
    const coOwner = await member(org, 'OWNER', 'leave-coowner-b');
    await org.client.post('/api/v1/organization/leave').expect(204);
    expect(await roleOf(org.organizationId, org.userId)).toBeNull();
    expect(await roleOf(org.organizationId, coOwner.userId)).toBe('OWNER');
  });

  it('refuses the last owner while others remain, and the only member', async () => {
    const org = await registerOwner(built.app, 'leave-last');
    const alone = await registerOwner(built.app, 'leave-alone');
    await member(org, 'AGENT', 'leave-last-a');

    const last = await org.client.post('/api/v1/organization/leave');
    expect(last.status).toBe(409);
    expect(code(last)).toBe('LAST_OWNER');
    expect(problemDetailsSchema.parse(last.body).detail).toMatch(/transfer ownership/i);

    const only = await alone.client.post('/api/v1/organization/leave');
    expect(only.status).toBe(409);
    expect(code(only)).toBe('LAST_OWNER');
    expect(problemDetailsSchema.parse(only.body).detail).toMatch(/delete the organization/i);

    expect(await roleOf(org.organizationId, org.userId)).toBe('OWNER');
    expect(await roleOf(alone.organizationId, alone.userId)).toBe('OWNER');
  });

  it('answers 401 signed out', async () => {
    const res = await supertest(built.app)
      .post('/api/v1/organization/leave')
      .set('Origin', 'http://localhost:5173');
    expect(res.status).toBe(401);
  });
});

/* ─── Transfer ownership ────────────────────────────────────────────────────── */

describe('POST /organization/transfer-ownership', () => {
  it('makes an agent the owner and the caller an admin, audited', async () => {
    const org = await registerOwner(built.app, 'xfer-agent');
    const agent = await member(org, 'AGENT', 'xfer-agent-a');
    await org.client
      .post('/api/v1/organization/transfer-ownership', {
        userId: agent.userId,
        currentPassword: PASSWORD,
      })
      .expect(204);
    expect(await roleOf(org.organizationId, agent.userId)).toBe('OWNER');
    expect(await roleOf(org.organizationId, org.userId)).toBe('ADMIN');
    const audit = await db.auditLog.findMany({
      where: { organizationId: org.organizationId, action: 'organization.ownership_transferred' },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]?.metadata).toMatchObject({
      fromUserId: org.userId,
      toUserId: agent.userId,
      newOwnerPreviousRole: 'AGENT',
      previousOwnerNewRole: 'ADMIN',
    });
    // Roles are re-read on every request, so the previous owner (now an admin) can't
    // transfer again.
    const again = await org.client.post('/api/v1/organization/transfer-ownership', {
      userId: agent.userId,
      currentPassword: PASSWORD,
    });
    expect(again.status).toBe(403);
  });

  it('works for an admin target too', async () => {
    const org = await registerOwner(built.app, 'xfer-admin');
    const admin = await member(org, 'ADMIN', 'xfer-admin-a');
    await org.client
      .post('/api/v1/organization/transfer-ownership', {
        userId: admin.userId,
        currentPassword: PASSWORD,
      })
      .expect(204);
    expect(await roleOf(org.organizationId, admin.userId)).toBe('OWNER');
  });

  it('refuses a wrong password (400) and changes nothing', async () => {
    const org = await registerOwner(built.app, 'xfer-pw');
    const agent = await member(org, 'AGENT', 'xfer-pw-a');
    const res = await org.client.post('/api/v1/organization/transfer-ownership', {
      userId: agent.userId,
      currentPassword: 'not the password',
    });
    expect(res.status).toBe(400);
    expect(problemDetailsSchema.parse(res.body).errors).toEqual([
      { path: 'body.currentPassword', message: 'Incorrect password' },
    ]);
    expect(await roleOf(org.organizationId, org.userId)).toBe('OWNER');
    expect(await roleOf(org.organizationId, agent.userId)).toBe('AGENT');
    // Still signed in.
    await org.client.get('/api/v1/organization').expect(200);
  });

  it('answers 404 for a member of another organization, and leaves them alone', async () => {
    const org = await registerOwner(built.app, 'xfer-cross');
    const other = await registerOwner(built.app, 'xfer-cross-other');
    const res = await org.client.post('/api/v1/organization/transfer-ownership', {
      userId: other.userId,
      currentPassword: PASSWORD,
    });
    expect(res.status).toBe(404);
    expect(await roleOf(org.organizationId, org.userId)).toBe('OWNER');
    expect(await roleOf(org.organizationId, other.userId)).toBeNull();
    expect(await roleOf(other.organizationId, other.userId)).toBe('OWNER');
  });

  it('refuses itself (400), an existing owner (409), admins and agents (403)', async () => {
    const org = await registerOwner(built.app, 'xfer-refuse');
    const coOwner = await member(org, 'OWNER', 'xfer-refuse-o');
    const admin = await member(org, 'ADMIN', 'xfer-refuse-ad');
    const agent = await member(org, 'AGENT', 'xfer-refuse-ag');

    const self = await org.client.post('/api/v1/organization/transfer-ownership', {
      userId: org.userId,
      currentPassword: PASSWORD,
    });
    expect(self.status).toBe(400);
    const owner = await org.client.post('/api/v1/organization/transfer-ownership', {
      userId: coOwner.userId,
      currentPassword: PASSWORD,
    });
    expect(owner.status).toBe(409);
    for (const caller of [admin, agent]) {
      const res = await caller.client.post('/api/v1/organization/transfer-ownership', {
        userId: agent.userId,
        currentPassword: PASSWORD,
      });
      expect(res.status).toBe(403);
    }
    expect(await roleOf(org.organizationId, org.userId)).toBe('OWNER');
    expect(await roleOf(org.organizationId, agent.userId)).toBe('AGENT');
  });

  it('refuses an organization ID in the body (strict contract)', async () => {
    const org = await registerOwner(built.app, 'xfer-strict');
    const agent = await member(org, 'AGENT', 'xfer-strict-a');
    const res = await org.client.post('/api/v1/organization/transfer-ownership', {
      userId: agent.userId,
      currentPassword: PASSWORD,
      organizationId: org.organizationId,
    });
    expect(res.status).toBe(400);
    expect(await roleOf(org.organizationId, agent.userId)).toBe('AGENT');
  });
});

/* ─── Delete ────────────────────────────────────────────────────────────────── */

/** An organization with a row in every tenant table. */
async function populate(org: RegisteredOwner, label: string) {
  const organizationId = org.organizationId;
  const agent = await member(org, 'AGENT', `${label}-agent`);
  const team = await db.team.create({ data: { organizationId, name: `Team ${label}` } });
  await db.teamMember.create({ data: { organizationId, teamId: team.id, userId: agent.userId } });
  const tag = await db.tag.create({ data: { organizationId, name: `tag-${label}` } });
  const customer = await db.customer.create({
    data: { organizationId, email: `${label}@example.com` },
  });
  const ticket = await db.ticket.create({
    data: {
      organizationId,
      number: 1,
      subject: 'Delete me',
      customerId: customer.id,
      assigneeUserId: agent.userId,
      teamId: team.id,
    },
  });
  // Advance the counter as the API does when it creates a ticket, so later API-created tickets
  // don't collide with this one's number on ("organizationId", "number").
  await db.organization.update({ where: { id: organizationId }, data: { ticketSequence: 1 } });
  await db.message.create({
    data: {
      organizationId,
      ticketId: ticket.id,
      authorType: 'CUSTOMER',
      authorCustomerId: customer.id,
      body: 'Hello',
    },
  });
  await db.ticketEvent.create({
    data: { organizationId, ticketId: ticket.id, actorUserId: agent.userId, type: 'CREATED' },
  });
  await db.ticketTag.create({ data: { organizationId, ticketId: ticket.id, tagId: tag.id } });
  await db.invitation.create({
    data: {
      organizationId,
      email: `inv-${label}@example.com`,
      tokenHash: randomBytes(32).toString('hex'),
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
  // Registration already created the default SLA policy, its targets and an audit entry.
  return { agent };
}

async function tenantCounts(organizationId: string) {
  const where = { organizationId };
  return {
    memberships: await db.membership.count({ where }),
    teamMembers: await db.teamMember.count({ where }),
    teams: await db.team.count({ where }),
    tags: await db.tag.count({ where }),
    customers: await db.customer.count({ where }),
    tickets: await db.ticket.count({ where }),
    messages: await db.message.count({ where }),
    events: await db.ticketEvent.count({ where }),
    ticketTags: await db.ticketTag.count({ where }),
    invitations: await db.invitation.count({ where }),
    slaPolicies: await db.slaPolicy.count({ where }),
    slaTargets: await db.slaTarget.count({ where }),
    auditLogs: await db.auditLog.count({ where }),
  };
}

const deleteBody = (name: string, currentPassword = PASSWORD) => ({
  confirmationName: name,
  currentPassword,
});

describe('DELETE /organization', () => {
  it('deletes the organization and every tenant row, keeping users and other organizations', async () => {
    const org = await registerOwner(built.app, 'del-full');
    const bystander = await registerOwner(built.app, 'del-bystander');
    const { agent } = await populate(org, 'del-full');
    await populate(bystander, 'del-bystander');
    const before = await tenantCounts(org.organizationId);
    expect(Object.values(before).every((n) => n > 0)).toBe(true);
    const bystanderBefore = await tenantCounts(bystander.organizationId);
    const name = (await db.organization.findUniqueOrThrow({ where: { id: org.organizationId } }))
      .name;

    await org.client.delete('/api/v1/organization').send(deleteBody(name)).expect(204);

    expect(await db.organization.findUnique({ where: { id: org.organizationId } })).toBeNull();
    expect(Object.values(await tenantCounts(org.organizationId)).every((n) => n === 0)).toBe(true);
    expect(await tenantCounts(bystander.organizationId)).toEqual(bystanderBefore);
    // Accounts are global: they stay, signed in, without that organization.
    expect(await db.user.count({ where: { id: { in: [org.userId, agent.userId] } } })).toBe(2);
    expect(await activeOrganizationOf(org.client)).toBeNull();
    expect(await activeOrganizationOf(agent.client)).toBeNull();
    const read = await agent.client.get('/api/v1/tickets');
    expect(read.status).toBe(403);
    expect(code(read)).toBe('NO_ACTIVE_ORGANIZATION');

    const event = built.logs.lines.find(
      (l) => l.event === 'organization.deleted' && l.organizationId === org.organizationId,
    );
    expect(event).toMatchObject({ actorUserId: org.userId, members: 2, tickets: 1, customers: 1 });
    expect(built.logs.text()).not.toContain(PASSWORD);
  });

  it('requires the exact name (case kept) and the right password; changes nothing otherwise', async () => {
    const org = await registerOwner(built.app, 'del-confirm');
    const name = (await db.organization.findUniqueOrThrow({ where: { id: org.organizationId } }))
      .name;
    const wrongCase = await org.client
      .delete('/api/v1/organization')
      .send(deleteBody(name.toUpperCase()));
    expect(wrongCase.status).toBe(400);
    expect(problemDetailsSchema.parse(wrongCase.body).errors?.[0]?.path).toBe(
      'body.confirmationName',
    );
    const wrongPassword = await org.client
      .delete('/api/v1/organization')
      .send(deleteBody(name, 'not the password'));
    expect(wrongPassword.status).toBe(400);
    expect(problemDetailsSchema.parse(wrongPassword.body).errors?.[0]?.path).toBe(
      'body.currentPassword',
    );
    expect(await db.organization.findUnique({ where: { id: org.organizationId } })).not.toBeNull();
    // Surrounding spaces don't matter.
    await org.client
      .delete('/api/v1/organization')
      .send(deleteBody(`  ${name} `))
      .expect(204);
  });

  it('is for owners only, and only ever the session’s organization', async () => {
    const org = await registerOwner(built.app, 'del-roles');
    const other = await registerOwner(built.app, 'del-roles-other');
    const admin = await member(org, 'ADMIN', 'del-roles-ad');
    const agent = await member(org, 'AGENT', 'del-roles-ag');
    const name = (await db.organization.findUniqueOrThrow({ where: { id: org.organizationId } }))
      .name;
    for (const caller of [admin, agent]) {
      const res = await caller.client.delete('/api/v1/organization').send(deleteBody(name));
      expect(res.status).toBe(403);
    }
    const otherName = (
      await db.organization.findUniqueOrThrow({ where: { id: other.organizationId } })
    ).name;
    // The other organization's name, or its ID in the body, never reaches it.
    expect(
      (await org.client.delete('/api/v1/organization').send(deleteBody(otherName))).status,
    ).toBe(400);
    const withId = await org.client
      .delete('/api/v1/organization')
      .send({ ...deleteBody(otherName), organizationId: other.organizationId });
    expect(withId.status).toBe(400);
    expect(
      await db.organization.count({
        where: { id: { in: [org.organizationId, other.organizationId] } },
      }),
    ).toBe(2);
  });
});

/* ─── Races ─────────────────────────────────────────────────────────────────── */

/**
 * Resolves once a session in this database is blocked on a lock while running a statement that
 * matches `statement` (an ILIKE pattern), so a test knows which request is waiting, and where.
 * Polls pg_stat_activity; no fixed sleeps.
 */
async function blockedOn(statement: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [row] = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
        AND query ILIKE ${statement}`;
    if ((row?.n ?? 0) > 0) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`No session became blocked on a statement like ${statement}`);
}

/**
 * Holds `ticketId` FOR KEY SHARE in a transaction of its own until `release()`. A deletion of
 * its organization then takes all of its locks, the Organization row included, deletes that
 * row and waits in the cascade, which must delete this ticket (FOR UPDATE): a deletion caught
 * after its organization lock, before its commit. `release()` is idempotent; `done` settles
 * once the transaction has ended and the lock is gone.
 */
async function holdTicket(ticketId: string) {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => (release = resolve));
  let locked: () => void = () => undefined;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const done = db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "Ticket" WHERE "id" = ${ticketId}::uuid FOR KEY SHARE`;
      locked();
      await released;
    },
    { timeout: 30_000 },
  );
  // Fails here, not later, if the transaction couldn't take the lock.
  await Promise.race([isLocked, done]);
  return { release, done };
}

const DELETE_WAITING = '%DELETE FROM%"Organization"%';

/**
 * Holds `organizationId`'s row FOR NO KEY UPDATE in a transaction of its own until `release()`.
 * Ticket creation's FOR KEY SHARE and its inserts' foreign-key checks pass it; the ticket-number
 * increment (an UPDATE) waits. `release()` is idempotent; `done` settles once the transaction
 * has ended and the lock is gone.
 */
async function holdOrganization(organizationId: string) {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => (release = resolve));
  let locked: () => void = () => undefined;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const done = db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "Organization" WHERE "id" = ${organizationId}::uuid FOR NO KEY UPDATE`;
      locked();
      await released;
    },
    { timeout: 30_000 },
  );
  await Promise.race([isLocked, done]);
  return { release, done };
}

/** Deadlocks PostgreSQL has detected in this database so far (cumulative statistics). */
async function deadlockCount(): Promise<number> {
  const [row] = await db.$queryRaw<{ n: number }[]>`
    SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()`;
  return row?.n ?? 0;
}

describe('organization lifecycle races', () => {
  // First in this block: the cumulative deadlock counter must not pick up a late report from an
  // uncoordinated race test below.
  it('a ticket created while a deletion takes its locks never deadlocks with it (SLA policy lock order)', async () => {
    const org = await registerOwner(built.app, 'race-delete-sla');
    const admin = await member(org, 'ADMIN', 'race-delete-sla-ad');
    const name = (await db.organization.findUniqueOrThrow({ where: { id: org.organizationId } }))
      .name;
    // Registration created the default policy: the new ticket references it.
    await db.slaPolicy.findFirstOrThrow({
      where: { organizationId: org.organizationId, isDefault: true },
    });
    const deadlocksBefore = await deadlockCount();

    const held = await holdOrganization(org.organizationId);
    const pending: Promise<Response>[] = [];
    try {
      // 1. The creation takes its locks up to the ticket number, then waits on the held row.
      const creation = Promise.resolve(
        admin.client.post('/api/v1/tickets', {
          subject: 'Created while the deletion locks',
          customer: { email: 'race-delete-sla-new@example.com' },
          message: 'Hello',
        }),
      );
      pending.push(creation);
      await blockedOn('%UPDATE%"Organization"%"ticketSequence"%');

      // 2. The deletion takes its locks in order until one is held: the SLA policy (held by the
      //    creation FOR KEY SHARE) or, if the creation hadn't locked it, the Organization row.
      //    Only the deletion runs `… FOR UPDATE` statements here.
      const deletion = Promise.resolve(
        org.client.delete('/api/v1/organization').send(deleteBody(name)),
      );
      pending.push(deletion);
      await blockedOn('%FOR UPDATE%');

      // 3. The creation goes on to insert the ticket, whose foreign key needs the SLA policy row.
      //    Holding it already, it finishes; otherwise it and the deletion would wait on each
      //    other (SlaPolicy ↔ Organization) until PostgreSQL aborted one.
      held.release();
      const [created, deleted] = [await creation, await deletion];
      for (const res of [created, deleted]) NO_500(res);
      expect(created.status).toBe(201);
      expect(deleted.status).toBe(204);
      expect(Object.values(await tenantCounts(org.organizationId)).every((n) => n === 0)).toBe(
        true,
      );
      // The retry would hide a deadlock from the statuses above; the database still counts it.
      expect(await deadlockCount()).toBe(deadlocksBefore);
    } finally {
      held.release();
      await held.done.catch(() => undefined);
      await Promise.allSettled(pending);
    }
  });

  it('two last owners leaving at once: exactly one succeeds, an owner always remains', async () => {
    const org = await registerOwner(built.app, 'race-leave');
    const coOwner = await member(org, 'OWNER', 'race-leave-b');
    await member(org, 'AGENT', 'race-leave-c');
    const results = await Promise.all([
      org.client.post('/api/v1/organization/leave'),
      coOwner.client.post('/api/v1/organization/leave'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([204, 409]);
    expect(
      await db.membership.count({ where: { organizationId: org.organizationId, role: 'OWNER' } }),
    ).toBe(1);
  });

  it('a sole owner transferring and leaving at once never leaves the organization ownerless', async () => {
    const org = await registerOwner(built.app, 'race-xfer-leave');
    const agent = await member(org, 'AGENT', 'race-xfer-leave-a');
    const [transfer, leave] = await Promise.all([
      org.client.post('/api/v1/organization/transfer-ownership', {
        userId: agent.userId,
        currentPassword: PASSWORD,
      }),
      org.client.post('/api/v1/organization/leave'),
    ]);
    for (const res of [transfer, leave]) NO_500(res);
    expect(
      await db.membership.count({ where: { organizationId: org.organizationId, role: 'OWNER' } }),
    ).toBeGreaterThanOrEqual(1);
    if (transfer.status === 204)
      expect(await roleOf(org.organizationId, agent.userId)).toBe('OWNER');
  });

  it('two owners transferring to different members at once: both apply in turn', async () => {
    const org = await registerOwner(built.app, 'race-xfer-two');
    const coOwner = await member(org, 'OWNER', 'race-xfer-two-o');
    const x = await member(org, 'AGENT', 'race-xfer-two-x');
    const y = await member(org, 'AGENT', 'race-xfer-two-y');
    const results = await Promise.all([
      org.client.post('/api/v1/organization/transfer-ownership', {
        userId: x.userId,
        currentPassword: PASSWORD,
      }),
      coOwner.client.post('/api/v1/organization/transfer-ownership', {
        userId: y.userId,
        currentPassword: PASSWORD,
      }),
    ]);
    expect(results.map((r) => r.status)).toEqual([204, 204]);
    expect(await roleOf(org.organizationId, x.userId)).toBe('OWNER');
    expect(await roleOf(org.organizationId, y.userId)).toBe('OWNER');
    expect(await roleOf(org.organizationId, org.userId)).toBe('ADMIN');
    expect(await roleOf(org.organizationId, coOwner.userId)).toBe('ADMIN');
  });

  it('transferring to a member being removed at the same moment stays consistent', async () => {
    const org = await registerOwner(built.app, 'race-xfer-remove');
    const coOwner = await member(org, 'OWNER', 'race-xfer-remove-o');
    const target = await member(org, 'AGENT', 'race-xfer-remove-t');
    const [transfer, removal] = await Promise.all([
      org.client.post('/api/v1/organization/transfer-ownership', {
        userId: target.userId,
        currentPassword: PASSWORD,
      }),
      coOwner.client.delete(`/api/v1/members/${target.userId}`),
    ]);
    for (const res of [transfer, removal]) NO_500(res);
    const owners = await db.membership.count({
      where: { organizationId: org.organizationId, role: 'OWNER' },
    });
    expect(owners).toBeGreaterThanOrEqual(1);
    if (transfer.status === 404) expect(removal.status).toBe(204);
  });

  it('deleting while tickets, removals and team changes are in flight: no 500, nothing left', async () => {
    const org = await registerOwner(built.app, 'race-delete');
    const { agent } = await populate(org, 'race-delete');
    const admin = await member(org, 'ADMIN', 'race-delete-ad');
    const team = await db.team.findFirstOrThrow({ where: { organizationId: org.organizationId } });
    const name = (await db.organization.findUniqueOrThrow({ where: { id: org.organizationId } }))
      .name;

    const writes = [
      ...Array.from({ length: 4 }, (_, i) =>
        admin.client.post('/api/v1/tickets', {
          subject: `In flight ${i}`,
          customer: { email: `flight-${i}@example.com` },
          message: 'Hello',
        }),
      ),
      admin.client.delete(`/api/v1/members/${agent.userId}`),
      admin.client.put(`/api/v1/teams/${team.id}/members/${admin.userId}`),
      admin.client.patch('/api/v1/organization', { name: 'Renamed during delete' }),
    ];
    const [deletion, ...others] = await Promise.all([
      org.client.delete('/api/v1/organization').send(deleteBody(name)),
      ...writes,
    ]);
    for (const res of [deletion, ...others]) NO_500(res);
    if (deletion.status === 204) {
      expect(Object.values(await tenantCounts(org.organizationId)).every((n) => n === 0)).toBe(
        true,
      );
    } else {
      // A rename won the race, so the typed name no longer matches: refused, nothing deleted.
      expect(deletion.status).toBe(400);
      expect(
        await db.organization.findUnique({ where: { id: org.organizationId } }),
      ).not.toBeNull();
    }
  });

  it('a ticket created while the deletion holds the organization waits, then answers 403', async () => {
    const org = await registerOwner(built.app, 'race-delete-ticket');
    await populate(org, 'race-delete-ticket');
    const admin = await member(org, 'ADMIN', 'race-delete-ticket-ad');
    const { id: ticketId } = await db.ticket.findFirstOrThrow({
      where: { organizationId: org.organizationId },
    });
    const name = (await db.organization.findUniqueOrThrow({ where: { id: org.organizationId } }))
      .name;
    const email = 'race-delete-ticket-new@example.com';

    const held = await holdTicket(ticketId);
    const pending: Promise<Response>[] = [];
    try {
      const deletion = Promise.resolve(
        org.client.delete('/api/v1/organization').send(deleteBody(name)),
      );
      pending.push(deletion);
      await blockedOn(DELETE_WAITING);

      const creation = Promise.resolve(
        admin.client.post('/api/v1/tickets', {
          subject: 'Created during delete',
          customer: { email },
          message: 'Hello',
        }),
      );
      pending.push(creation);
      // Waiting on the deletion's SLA policy lock, before inserting anything: ticket creation
      // locks the default SLA policy before the Organization row, as the deletion does.
      await blockedOn('%"SlaPolicy"%FOR KEY SHARE%');

      held.release();
      const [deleted, created] = [await deletion, await creation];
      for (const res of [deleted, created]) NO_500(res);
      expect(deleted.status).toBe(204);
      expect(created.status).toBe(403);
      expect(code(created)).toBe('NO_ACTIVE_ORGANIZATION');
      expect(Object.values(await tenantCounts(org.organizationId)).every((n) => n === 0)).toBe(
        true,
      );
      expect(
        await db.customer.count({ where: { organizationId: org.organizationId, email } }),
      ).toBe(0);
    } finally {
      held.release();
      await held.done.catch(() => undefined);
      await Promise.allSettled(pending);
    }
  });

  it('a rename while the deletion holds the organization waits, then answers 403', async () => {
    const org = await registerOwner(built.app, 'race-delete-rename');
    await populate(org, 'race-delete-rename');
    const admin = await member(org, 'ADMIN', 'race-delete-rename-ad');
    const { id: ticketId } = await db.ticket.findFirstOrThrow({
      where: { organizationId: org.organizationId },
    });
    const name = (await db.organization.findUniqueOrThrow({ where: { id: org.organizationId } }))
      .name;

    const held = await holdTicket(ticketId);
    const pending: Promise<Response>[] = [];
    try {
      const deletion = Promise.resolve(
        org.client.delete('/api/v1/organization').send(deleteBody(name)),
      );
      pending.push(deletion);
      await blockedOn(DELETE_WAITING);

      const rename = Promise.resolve(
        admin.client.patch('/api/v1/organization', { name: 'Renamed during delete' }),
      );
      pending.push(rename);
      await blockedOn('%SELECT "id" FROM "Organization"%FOR UPDATE%');

      held.release();
      const [deleted, renamed] = [await deletion, await rename];
      for (const res of [deleted, renamed]) NO_500(res);
      expect(deleted.status).toBe(204);
      expect(renamed.status).toBe(403);
      expect(code(renamed)).toBe('NO_ACTIVE_ORGANIZATION');
      expect(await db.organization.findUnique({ where: { id: org.organizationId } })).toBeNull();
    } finally {
      held.release();
      await held.done.catch(() => undefined);
      await Promise.allSettled(pending);
    }
  });
});
