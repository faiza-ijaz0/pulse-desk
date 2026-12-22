import { createTicketRequestSchema, type TicketPriority } from '@pulsedesk/shared';
import { describe, expect, it } from 'vitest';
import type { TenantContext } from '../../http/auth-context.ts';
import { NoActiveOrganizationError } from '../../http/errors.ts';
import { SlaPauseGateUnavailableError, SlaPauseInvariantError } from '../sla/sla-pause-gate.ts';
import { createTicketWrites } from './ticket-writes.ts';
import type {
  LockedTicket,
  SlaTarget,
  TicketChanges,
  TicketsRepository,
  TicketWriteScope,
} from './tickets.repository.ts';

// Priority changes and SLA due dates, without a database: an in-memory write scope records
// what update() would write. (The API integration suite covers the real repository.)
const MINUTE = 60_000;
const CREATED = new Date('2026-10-20T08:00:00.000Z');
const at = (minutes: number) => new Date(CREATED.getTime() + minutes * MINUTE);

// Minutes from creation, per priority, as in a default policy.
const TARGETS: Record<TicketPriority, { firstResponse: number; resolution: number }> = {
  URGENT: { firstResponse: 30, resolution: 240 },
  HIGH: { firstResponse: 60, resolution: 480 },
  NORMAL: { firstResponse: 240, resolution: 1440 },
  LOW: { firstResponse: 480, resolution: 4320 },
};

const tenant: TenantContext = {
  organizationId: '00000000-0000-4000-8000-000000000001',
  userId: '00000000-0000-4000-8000-000000000002',
  role: 'AGENT',
  requestId: 'test-request',
};

function urgentTicket(overrides: Partial<LockedTicket> = {}): LockedTicket {
  return {
    id: '00000000-0000-4000-8000-000000000003',
    number: 1,
    status: 'OPEN',
    priority: 'URGENT',
    assigneeUserId: null,
    teamId: null,
    slaPolicyId: '00000000-0000-4000-8000-000000000004',
    createdAt: CREATED,
    firstResponseDueAt: at(TARGETS.URGENT.firstResponse),
    resolutionDueAt: at(TARGETS.URGENT.resolution),
    firstRespondedAt: null,
    solvedAt: null,
    closedAt: null,
    resolutionBreachedAt: null,
    slaPausedAt: null,
    slaPausedMs: 0,
    tags: [],
    ...overrides,
  };
}

/** Changes the ticket's priority at `now` and returns what update() wrote to the ticket. */
async function changePriority(
  ticket: LockedTicket,
  priority: TicketPriority,
  now: Date,
): Promise<{ changes: TicketChanges; eventTypes: string[] }> {
  const written: { changes?: TicketChanges; eventTypes: string[] } = { eventTypes: [] };
  const scope = {
    existingReferences: () =>
      Promise.resolve({ userIds: new Set(), teamIds: new Set(), tagIds: new Set() }),
    lockTicket: () => Promise.resolve(ticket),
    slaPauseGate: () => Promise.resolve({ state: 'ACTIVE', contractVersion: 1 }),
    slaTarget: (slaPolicyId: string, p: TicketPriority): Promise<SlaTarget> =>
      Promise.resolve({
        slaPolicyId,
        firstResponseMinutes: TARGETS[p].firstResponse,
        resolutionMinutes: TARGETS[p].resolution,
      }),
    updateTicket: (_id: string, changes: TicketChanges) => {
      written.changes = changes;
      return Promise.resolve();
    },
    changeTags: () => Promise.resolve(),
    addEvents: (_id: string, _userId: string, _at: Date, events: { type: string }[]) => {
      written.eventTypes.push(...events.map((e) => e.type));
      return Promise.resolve();
    },
  } as unknown as TicketWriteScope;
  const repository = {
    write: (_organizationId: string, fn: (s: TicketWriteScope) => Promise<number>) => fn(scope),
  } as unknown as TicketsRepository;

  const writes = createTicketWrites({ repository, clock: { now: () => now } });
  await writes.update(tenant, ticket.number, { priority });
  if (!written.changes) throw new Error('update() wrote nothing');
  return { changes: written.changes, eventTypes: written.eventTypes };
}

describe('changing priority: SLA due dates', () => {
  it('moves due dates that have not been reached yet to the new priority', async () => {
    const { changes, eventTypes } = await changePriority(urgentTicket(), 'LOW', at(10));
    expect(changes).toMatchObject({
      priority: 'LOW',
      firstResponseDueAt: at(TARGETS.LOW.firstResponse),
      resolutionDueAt: at(TARGETS.LOW.resolution),
    });
    expect(eventTypes).toEqual(['PRIORITY_CHANGED']);
  });

  it('keeps a due date that has passed, so lowering the priority does not undo a breach', async () => {
    // First response was due at 30 min and is unmet at 45 min; resolution (240 min) isn't due yet.
    const { changes, eventTypes } = await changePriority(urgentTicket(), 'LOW', at(45));
    expect(changes.priority).toBe('LOW');
    expect(changes).not.toHaveProperty('firstResponseDueAt');
    expect(changes.resolutionDueAt).toEqual(at(TARGETS.LOW.resolution));
    expect(eventTypes).toEqual(['PRIORITY_CHANGED']);
  });

  it('keeps a due date reached exactly at the time of the change', async () => {
    const { changes } = await changePriority(urgentTicket(), 'LOW', at(30));
    expect(changes).not.toHaveProperty('firstResponseDueAt');
  });

  it('keeps both due dates once both have passed, for any new priority', async () => {
    for (const priority of ['LOW', 'HIGH'] as const) {
      const { changes } = await changePriority(urgentTicket(), priority, at(300));
      expect(changes, priority).not.toHaveProperty('firstResponseDueAt');
      expect(changes, priority).not.toHaveProperty('resolutionDueAt');
      expect(changes.priority).toBe(priority);
    }
  });

  it('keeps a passed resolution due date on a reopened ticket', async () => {
    const reopened = urgentTicket({ firstRespondedAt: at(5), solvedAt: null });
    const { changes } = await changePriority(reopened, 'LOW', at(300));
    expect(changes).not.toHaveProperty('resolutionDueAt');
  });

  it('still leaves met targets alone', async () => {
    const replied = urgentTicket({ firstRespondedAt: at(5) });
    const { changes } = await changePriority(replied, 'LOW', at(10));
    expect(changes).not.toHaveProperty('firstResponseDueAt');
    expect(changes.resolutionDueAt).toEqual(at(TARGETS.LOW.resolution));
  });
});

/* ─── M8: the resolution SLA pauses while PENDING ───────────────────────────── */

/**
 * A ticket "row" that each write updates, as the database would: every update() reads the
 * row as the previous write left it (the row lock serializes concurrent writes this way).
 */
function ticketRow(initial: LockedTicket) {
  let row = initial;
  const writes: TicketChanges[] = [];
  const scope = {
    existingReferences: () =>
      Promise.resolve({ userIds: new Set(), teamIds: new Set(), tagIds: new Set() }),
    lockTicket: () => Promise.resolve(row),
    // M9: pausing is in effect for these M8 cases (the gate is ACTIVE).
    slaPauseGate: () => Promise.resolve({ state: 'ACTIVE', contractVersion: 1 }),
    slaTarget: (slaPolicyId: string, p: TicketPriority): Promise<SlaTarget> =>
      Promise.resolve({
        slaPolicyId,
        firstResponseMinutes: TARGETS[p].firstResponse,
        resolutionMinutes: TARGETS[p].resolution,
      }),
    updateTicket: (_id: string, changes: TicketChanges) => {
      writes.push(changes);
      const { updatedAt: _updatedAt, firstRespondedAt: _first, ...rest } = changes;
      row = { ...row, ...rest };
      return Promise.resolve();
    },
    changeTags: () => Promise.resolve(),
    addEvents: () => Promise.resolve(),
  } as unknown as TicketWriteScope;
  const repository = {
    write: (_organizationId: string, fn: (s: TicketWriteScope) => Promise<number>) => fn(scope),
  } as unknown as TicketsRepository;
  return {
    update: (input: Parameters<ReturnType<typeof createTicketWrites>['update']>[2], now: Date) =>
      createTicketWrites({ repository, clock: { now: () => now } }).update(tenant, 1, input),
    get row() {
      return row;
    },
    writes,
  };
}

describe('status changes: the resolution SLA pause', () => {
  it('starts a pause on entering PENDING, from OPEN or ON_HOLD, and leaves the due date', async () => {
    for (const status of ['OPEN', 'ON_HOLD'] as const) {
      const t = ticketRow(urgentTicket({ status }));
      await t.update({ status: 'PENDING' }, at(100));
      expect(t.writes[0]).toMatchObject({ status: 'PENDING', slaPausedAt: at(100) });
      expect(t.writes[0]).not.toHaveProperty('resolutionDueAt');
      expect(t.writes[0]).not.toHaveProperty('slaPausedMs');
    }
  });

  it.each(['OPEN', 'ON_HOLD', 'SOLVED'] as const)(
    'ends the pause on PENDING → %s: adds it to the total and pushes the due date out',
    async (to) => {
      const t = ticketRow(
        urgentTicket({ status: 'PENDING', slaPausedAt: at(100), slaPausedMs: 5 * MINUTE }),
      );
      await t.update({ status: to }, at(160));
      expect(t.writes[0]).toMatchObject({
        status: to,
        slaPausedAt: null,
        slaPausedMs: 5 * MINUTE + 60 * MINUTE,
        resolutionDueAt: at(TARGETS.URGENT.resolution + 60),
      });
      if (to === 'SOLVED') expect(t.writes[0]?.solvedAt).toEqual(at(160));
    },
  );

  it('leaves the pause alone for changes not into or out of PENDING', async () => {
    const t = ticketRow(urgentTicket({ status: 'ON_HOLD' }));
    await t.update({ status: 'OPEN' }, at(100));
    expect(t.writes[0]).toEqual({
      status: 'OPEN',
      solvedAt: null,
      closedAt: null,
      updatedAt: at(100),
    });
  });

  it('never moves a due date that was already missed when the pause began', async () => {
    const late = urgentTicket({
      status: 'PENDING',
      slaPausedAt: at(TARGETS.URGENT.resolution + 1),
    });
    const t = ticketRow(late);
    await t.update({ status: 'OPEN' }, at(400));
    expect(t.writes[0]).not.toHaveProperty('resolutionDueAt');
    expect(t.writes[0]?.slaPausedMs).toBe((400 - TARGETS.URGENT.resolution - 1) * MINUTE);
  });

  it('counts repeated pauses once each, preserving the time left', async () => {
    const t = ticketRow(urgentTicket()); // 240 min target
    await t.update({ status: 'PENDING' }, at(60)); // 60 min used
    await t.update({ status: 'OPEN' }, at(120)); // paused 60
    await t.update({ status: 'PENDING' }, at(150)); // 90 min used
    await t.update({ status: 'SOLVED' }, at(400)); // paused 250, then solved
    expect(t.row).toMatchObject({
      status: 'SOLVED',
      slaPausedAt: null,
      slaPausedMs: (60 + 250) * MINUTE,
      resolutionDueAt: at(240 + 60 + 250),
      solvedAt: at(400),
    });
    // 240 − 90 used = 150 min were left when the last pause began; solved at the resume.
    expect((t.row.resolutionDueAt?.getTime() ?? 0) - at(400).getTime()).toBe(150 * MINUTE);
  });

  it('serializes two simultaneous resumes into one: the second changes nothing', async () => {
    const t = ticketRow(urgentTicket({ status: 'PENDING', slaPausedAt: at(100) }));
    // The row lock makes concurrent requests run one after another against the fresh row.
    await t.update({ status: 'OPEN' }, at(160));
    await t.update({ status: 'OPEN' }, at(161));
    expect(t.writes).toHaveLength(1);
    expect(t.row).toMatchObject({ slaPausedMs: 60 * MINUTE, slaPausedAt: null });
  });

  it('leaves first response alone while PENDING', async () => {
    const t = ticketRow(urgentTicket());
    await t.update({ status: 'PENDING' }, at(10));
    await t.update({ status: 'OPEN' }, at(100));
    expect(t.writes.some((w) => 'firstResponseDueAt' in w)).toBe(false);
    expect(t.row.firstResponseDueAt).toEqual(at(TARGETS.URGENT.firstResponse));
  });
});

describe('priority changes: the resolution SLA pause', () => {
  it('after pauses, the new due date counts the finished paused time', async () => {
    const t = ticketRow(urgentTicket({ slaPausedMs: 90 * MINUTE, resolutionDueAt: at(240 + 90) }));
    await t.update({ priority: 'HIGH' }, at(10));
    expect(t.writes[0]?.resolutionDueAt).toEqual(at(TARGETS.HIGH.resolution + 90));
    // First response never pauses: from creation.
    expect(t.writes[0]?.firstResponseDueAt).toEqual(at(TARGETS.HIGH.firstResponse));
  });

  it('while paused, judges "already reached" at the pause start, not now', async () => {
    // Paused at 100, before the 240 min due date; now is long after the stored due date.
    const t = ticketRow(urgentTicket({ status: 'PENDING', slaPausedAt: at(100) }));
    await t.update({ priority: 'LOW' }, at(1_000));
    expect(t.writes[0]?.resolutionDueAt).toEqual(at(TARGETS.LOW.resolution));
    // The current pause is added on resume: 900 min.
    await t.update({ status: 'OPEN' }, at(1_000));
    expect(t.row.resolutionDueAt).toEqual(at(TARGETS.LOW.resolution + 900));
  });

  it('while paused, keeps a due date that was missed before the pause', async () => {
    const t = ticketRow(
      urgentTicket({ status: 'PENDING', slaPausedAt: at(TARGETS.URGENT.resolution + 10) }),
    );
    await t.update({ priority: 'LOW' }, at(1_000));
    expect(t.writes[0]).not.toHaveProperty('resolutionDueAt');
  });

  it('leaving PENDING and changing priority at once counts the just-finished pause', async () => {
    const t = ticketRow(
      urgentTicket({ status: 'PENDING', slaPausedAt: at(100), slaPausedMs: 30 * MINUTE }),
    );
    await t.update({ status: 'OPEN', priority: 'HIGH' }, at(160));
    expect(t.writes[0]).toMatchObject({
      status: 'OPEN',
      priority: 'HIGH',
      slaPausedAt: null,
      slaPausedMs: 90 * MINUTE,
      resolutionDueAt: at(TARGETS.HIGH.resolution + 90),
    });
  });

  it('entering PENDING and changing priority at once starts the pause from the new due date', async () => {
    const t = ticketRow(urgentTicket());
    await t.update({ status: 'PENDING', priority: 'HIGH' }, at(100));
    expect(t.writes[0]).toMatchObject({
      slaPausedAt: at(100),
      resolutionDueAt: at(TARGETS.HIGH.resolution),
    });
    await t.update({ status: 'OPEN' }, at(130));
    expect(t.row.resolutionDueAt).toEqual(at(TARGETS.HIGH.resolution + 30));
  });

  it('never shortens the clock: priority back and forth after a pause lands where it started', async () => {
    const t = ticketRow(urgentTicket({ slaPausedMs: 45 * MINUTE, resolutionDueAt: at(240 + 45) }));
    await t.update({ priority: 'LOW' }, at(50));
    await t.update({ priority: 'URGENT' }, at(60));
    expect(t.row.resolutionDueAt).toEqual(at(240 + 45));
  });
});

// M9: the SLA pause gate, read after the row lock, decides whether a status change keeps the
// pause books; a gate this code can't use, or a ticket contradicting it, refuses the write.
type Gate = { state: 'DORMANT' | 'ACTIVE'; contractVersion: number } | null;

async function changeStatus(
  ticket: LockedTicket,
  status: LockedTicket['status'],
  now: Date,
  gate: Gate,
): Promise<{ changes: TicketChanges | undefined; calls: string[] }> {
  const calls: string[] = [];
  let changes: TicketChanges | undefined;
  const scope = {
    existingReferences: () => {
      calls.push('existingReferences');
      return Promise.resolve({ userIds: new Set(), teamIds: new Set(), tagIds: new Set() });
    },
    lockTicket: () => {
      calls.push('lockTicket');
      return Promise.resolve(ticket);
    },
    slaPauseGate: () => {
      calls.push('slaPauseGate');
      return Promise.resolve(gate);
    },
    updateTicket: (_id: string, c: TicketChanges) => {
      calls.push('updateTicket');
      changes = c;
      return Promise.resolve();
    },
    changeTags: () => Promise.resolve(),
    addEvents: () => Promise.resolve(),
  } as unknown as TicketWriteScope;
  const repository = {
    write: (_organizationId: string, fn: (s: TicketWriteScope) => Promise<number>) => fn(scope),
  } as unknown as TicketsRepository;
  const writes = createTicketWrites({ repository, clock: { now: () => now } });
  await writes.update(tenant, ticket.number, { status });
  return { changes, calls };
}

const ACTIVE: Gate = { state: 'ACTIVE', contractVersion: 1 };
const DORMANT: Gate = { state: 'DORMANT', contractVersion: 1 };

describe('status changes and the SLA pause gate (M9)', () => {
  it('reads the gate only after locking the ticket row, and before writing', async () => {
    const { calls } = await changeStatus(urgentTicket(), 'PENDING', at(10), ACTIVE);
    expect(calls).toEqual(['existingReferences', 'lockTicket', 'slaPauseGate', 'updateTicket']);
  });

  it('ACTIVE: entering PENDING starts a pause at the injected clock’s now', async () => {
    const { changes } = await changeStatus(urgentTicket(), 'PENDING', at(10), ACTIVE);
    expect(changes).toMatchObject({ status: 'PENDING', slaPausedAt: at(10) });
  });

  it('ACTIVE: leaving PENDING ends the pause and banks it', async () => {
    const paused = urgentTicket({ status: 'PENDING', slaPausedAt: at(10) });
    const { changes } = await changeStatus(paused, 'OPEN', at(70), ACTIVE);
    expect(changes).toMatchObject({
      status: 'OPEN',
      slaPausedAt: null,
      slaPausedMs: 60 * MINUTE,
      resolutionDueAt: at(TARGETS.URGENT.resolution + 60),
    });
  });

  it('DORMANT: entering PENDING writes no pause start (the pre-M8 behaviour)', async () => {
    const { changes } = await changeStatus(urgentTicket(), 'PENDING', at(10), DORMANT);
    expect(changes).toMatchObject({ status: 'PENDING' });
    expect(changes).not.toHaveProperty('slaPausedAt');
    expect(changes).not.toHaveProperty('slaPausedMs');
    expect(changes).not.toHaveProperty('resolutionDueAt');
  });

  it('DORMANT: refuses to write a ticket that carries a pause start (I2), writing nothing', async () => {
    const paused = urgentTicket({ status: 'PENDING', slaPausedAt: at(10) });
    const result = changeStatus(paused, 'OPEN', at(70), DORMANT);
    await expect(result).rejects.toThrow(SlaPauseInvariantError);
  });

  it.each([
    ['missing', null, 'gate_missing'],
    ['on another contract', { state: 'ACTIVE', contractVersion: 2 } as const, 'contract_mismatch'],
  ])('refuses with a 503 when the gate is %s', async (_label, gate, violation) => {
    const result = changeStatus(urgentTicket(), 'PENDING', at(10), gate);
    await expect(result).rejects.toBeInstanceOf(SlaPauseGateUnavailableError);
    await expect(result).rejects.toMatchObject({ status: 503, violation });
  });
});

/* ─── M9: edits that don't change status never read the gate ───────────────── */

const ASSIGNEE = '00000000-0000-4000-8000-000000000005';
const TEAM = '00000000-0000-4000-8000-000000000006';
const TAG_A = '00000000-0000-4000-8000-000000000007';
const TAG_B = '00000000-0000-4000-8000-000000000008';

/** Runs one PATCH against a fake scope whose gate is `gate`; records every call and write. */
async function editTicket(
  ticket: LockedTicket,
  input: Parameters<ReturnType<typeof createTicketWrites>['update']>[2],
  now: Date,
  gate: Gate,
) {
  const calls: string[] = [];
  const written: {
    changes?: TicketChanges;
    tags?: { added: string[]; removed: string[] };
    eventTypes: string[];
  } = { eventTypes: [] };
  const scope = {
    existingReferences: () => {
      calls.push('existingReferences');
      return Promise.resolve({
        userIds: new Set([ASSIGNEE]),
        teamIds: new Set([TEAM]),
        tagIds: new Set([TAG_A, TAG_B]),
      });
    },
    lockTicket: () => {
      calls.push('lockTicket');
      return Promise.resolve(ticket);
    },
    slaPauseGate: () => {
      calls.push('slaPauseGate');
      return Promise.resolve(gate);
    },
    slaTarget: (slaPolicyId: string, p: TicketPriority): Promise<SlaTarget> =>
      Promise.resolve({
        slaPolicyId,
        firstResponseMinutes: TARGETS[p].firstResponse,
        resolutionMinutes: TARGETS[p].resolution,
      }),
    updateTicket: (_id: string, c: TicketChanges) => {
      calls.push('updateTicket');
      written.changes = c;
      return Promise.resolve();
    },
    changeTags: (_id: string, added: string[], removed: string[]) => {
      written.tags = { added, removed };
      return Promise.resolve();
    },
    addEvents: (_id: string, _userId: string, _at: Date, events: { type: string }[]) => {
      written.eventTypes.push(...events.map((e) => e.type));
      return Promise.resolve();
    },
  } as unknown as TicketWriteScope;
  const repository = {
    write: (_organizationId: string, fn: (s: TicketWriteScope) => Promise<number>) => fn(scope),
  } as unknown as TicketsRepository;
  // An admin, so assigning to someone else is allowed (assertCanAssign).
  const admin: TenantContext = { ...tenant, role: 'ADMIN' };
  const writes = createTicketWrites({ repository, clock: { now: () => now } });
  await writes.update(admin, ticket.number, input);
  return { ...written, calls };
}

// A gate the status path refuses (503 / 500), and the normal DORMANT gate.
const UNUSABLE_GATES: [string, Gate][] = [
  ['missing', null],
  ['on another contract', { state: 'ACTIVE', contractVersion: 2 }],
  ['DORMANT', DORMANT],
];

describe('non-status edits and the SLA pause gate (M9)', () => {
  it.each(UNUSABLE_GATES)(
    'priority: with the gate %s, due dates follow the new priority and the gate is never read',
    async (_label, gate) => {
      const { changes, eventTypes, calls } = await editTicket(
        urgentTicket(),
        { priority: 'LOW' },
        at(10),
        gate,
      );
      expect(calls).not.toContain('slaPauseGate');
      expect(changes).toEqual({
        priority: 'LOW',
        firstResponseDueAt: at(TARGETS.LOW.firstResponse),
        resolutionDueAt: at(TARGETS.LOW.resolution),
        updatedAt: at(10),
      });
      expect(eventTypes).toEqual(['PRIORITY_CHANGED']);
    },
  );

  it.each(UNUSABLE_GATES)(
    'priority: with the gate %s, finished pauses still count toward the new due date',
    async (_label, gate) => {
      // Banked pause time from an earlier ACTIVE period (deactivation keeps the total).
      const ticket = urgentTicket({
        slaPausedMs: 30 * MINUTE,
        resolutionDueAt: at(TARGETS.URGENT.resolution + 30),
      });
      const { changes, calls } = await editTicket(ticket, { priority: 'HIGH' }, at(10), gate);
      expect(calls).not.toContain('slaPauseGate');
      expect(changes?.resolutionDueAt).toEqual(at(TARGETS.HIGH.resolution + 30));
      expect(changes).not.toHaveProperty('slaPausedAt');
      expect(changes).not.toHaveProperty('slaPausedMs');
    },
  );

  it.each(UNUSABLE_GATES)(
    'assignee and team: with the gate %s, the change is written and the gate is never read',
    async (_label, gate) => {
      const { changes, eventTypes, calls } = await editTicket(
        urgentTicket(),
        { assigneeUserId: ASSIGNEE, teamId: TEAM },
        at(10),
        gate,
      );
      expect(calls).toEqual(['existingReferences', 'lockTicket', 'updateTicket']);
      expect(changes).toEqual({ assigneeUserId: ASSIGNEE, teamId: TEAM, updatedAt: at(10) });
      expect(eventTypes).toEqual(['ASSIGNED', 'TEAM_CHANGED']);
    },
  );

  it.each(UNUSABLE_GATES)(
    'tags: with the gate %s, the tag set is replaced and the gate is never read',
    async (_label, gate) => {
      const ticket = urgentTicket({ tags: [{ tagId: TAG_A }] });
      const { tags, eventTypes, calls } = await editTicket(
        ticket,
        { tagIds: [TAG_B] },
        at(10),
        gate,
      );
      expect(calls).not.toContain('slaPauseGate');
      expect(tags).toEqual({ added: [TAG_B], removed: [TAG_A] });
      expect(eventTypes).toEqual(['TAGS_CHANGED']);
    },
  );

  it('a status equal to the current one is not a status change: no gate read, no write', async () => {
    const { calls, changes } = await editTicket(urgentTicket(), { status: 'OPEN' }, at(10), null);
    expect(calls).toEqual(['existingReferences', 'lockTicket']);
    expect(changes).toBeUndefined();
  });

  it('a status change bundled with other edits is still refused as a whole when the gate is missing', async () => {
    const result = editTicket(
      urgentTicket(),
      { status: 'PENDING', priority: 'LOW', assigneeUserId: ASSIGNEE, tagIds: [TAG_A] },
      at(10),
      null,
    );
    await expect(result).rejects.toBeInstanceOf(SlaPauseGateUnavailableError);
  });

  it('a non-status edit of a ticket that breaks I2 under a DORMANT gate is not blocked', async () => {
    // The status path refuses such a ticket (500); other edits don't touch pause columns.
    const ticket = urgentTicket({ status: 'PENDING', slaPausedAt: at(5) });
    const { changes, calls } = await editTicket(
      ticket,
      { assigneeUserId: ASSIGNEE },
      at(10),
      DORMANT,
    );
    expect(calls).not.toContain('slaPauseGate');
    expect(changes).toEqual({ assigneeUserId: ASSIGNEE, updatedAt: at(10) });
  });
});

describe('creating a ticket: the organization check', () => {
  const input = createTicketRequestSchema.parse({
    subject: 'Printer on fire',
    customer: { email: 'pat@example.com' },
    message: 'Please help',
  });

  /** A scope that records each call; `organizationExists` answers `exists`. */
  function recordingScope(exists: boolean) {
    const calls: string[] = [];
    const record =
      <T>(name: string, value: T) =>
      () => {
        calls.push(name);
        return Promise.resolve(value);
      };
    const scope = {
      existingReferences: record('existingReferences', {
        userIds: new Set(),
        teamIds: new Set(),
        tagIds: new Set(),
      }),
      organizationExists: record('organizationExists', exists),
      upsertCustomer: record('upsertCustomer', { id: 'customer-1' }),
      defaultSlaTarget: record('defaultSlaTarget', null),
      nextTicketNumber: record('nextTicketNumber', 7),
      createTicket: record('createTicket', { id: 'ticket-1' }),
      changeTags: record('changeTags', undefined),
      createMessage: record('createMessage', { id: 'message-1' }),
      addEvents: record('addEvents', undefined),
    } as unknown as TicketWriteScope;
    const repository = {
      write: (_organizationId: string, fn: (s: TicketWriteScope) => Promise<number>) => fn(scope),
    } as unknown as TicketsRepository;
    return { writes: createTicketWrites({ repository, clock: { now: () => CREATED } }), calls };
  }

  it('locks the referenced rows and the default SLA policy before the organization, then inserts', async () => {
    const { writes, calls } = recordingScope(true);
    await expect(writes.create(tenant, input)).resolves.toBe(7);
    expect(calls).toEqual([
      'existingReferences',
      'defaultSlaTarget',
      'organizationExists',
      'upsertCustomer',
      'nextTicketNumber',
      'createTicket',
      'changeTags',
      'createMessage',
      'addEvents',
    ]);
  });

  it('answers NO_ACTIVE_ORGANIZATION and writes nothing once the organization is gone', async () => {
    const { writes, calls } = recordingScope(false);
    const error: unknown = await writes.create(tenant, input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NoActiveOrganizationError);
    expect(error).toMatchObject({ status: 403, code: 'NO_ACTIVE_ORGANIZATION' });
    expect(calls).toEqual(['existingReferences', 'defaultSlaTarget', 'organizationExists']);
  });
});
