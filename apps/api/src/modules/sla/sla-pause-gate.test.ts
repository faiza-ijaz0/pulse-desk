import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../lib/logger.ts';
import type {
  GateScope,
  RunningPause,
  SlaPauseGateRepository,
} from './sla-pause-gate.repository.ts';
import { createSlaPauseGateService } from './sla-pause-gate.service.ts';
import {
  decideActivation,
  decideDeactivation,
  pausingInEffect,
  slaPauseViolations,
  SlaPauseGateUnavailableError,
  SlaPauseInvariantError,
  type SlaPauseFacts,
  type SlaPauseGate,
} from './sla-pause-gate.ts';

const ACTIVE: SlaPauseGate = { state: 'ACTIVE', contractVersion: 1 };
const DORMANT: SlaPauseGate = { state: 'DORMANT', contractVersion: 1 };
const facts = (gate: SlaPauseGate | null, paused = 0, unstamped = 0): SlaPauseFacts => ({
  gate,
  pausedTickets: paused,
  unstampedPendingTickets: unstamped,
});

describe('slaPauseViolations', () => {
  it.each([
    ['consistent DORMANT', facts(DORMANT, 0, 3), []],
    ['consistent ACTIVE', facts(ACTIVE, 3, 0), []],
    ['a missing gate', facts(null), ['gate_missing']],
    ['another contract', facts({ ...ACTIVE, contractVersion: 2 }), ['contract_mismatch']],
    ['DORMANT with pause starts (I2)', facts(DORMANT, 1), ['dormant_with_pause_starts']],
    ['ACTIVE with unstamped PENDING (I3)', facts(ACTIVE, 0, 1), ['active_with_unstamped_pending']],
  ] as const)('%s', (_label, input, expected) => {
    expect(slaPauseViolations(input)).toEqual(expected);
  });
});

describe('decideActivation', () => {
  it('proceeds from a consistent DORMANT gate', () => {
    expect(decideActivation(facts(DORMANT, 0, 2))).toEqual({ kind: 'proceed' });
  });
  it('is a no-op on a consistent ACTIVE gate (retries and repeated restarts are safe)', () => {
    expect(decideActivation(facts(ACTIVE, 2, 0))).toEqual({
      kind: 'noop',
      reason: 'already_active',
    });
  });
  it.each([
    [facts(null), ['gate_missing']],
    [facts({ ...DORMANT, contractVersion: 2 }), ['contract_mismatch']],
    [facts(DORMANT, 1), ['dormant_with_pause_starts']],
    [facts(ACTIVE, 0, 1), ['active_with_unstamped_pending']],
  ] as const)('refuses an inconsistent state without repairing it: %j', (input, violations) => {
    expect(decideActivation(input)).toEqual({ kind: 'refused', violations });
  });
});

describe('decideDeactivation', () => {
  it('proceeds from ACTIVE, even with unstamped PENDING tickets (nothing is invented for them)', () => {
    expect(decideDeactivation(facts(ACTIVE, 2, 1))).toEqual({ kind: 'proceed' });
  });
  it('is a no-op on a consistent DORMANT gate', () => {
    expect(decideDeactivation(facts(DORMANT))).toEqual({
      kind: 'noop',
      reason: 'already_dormant',
    });
  });
  it.each([
    [facts(null), ['gate_missing']],
    [facts({ ...ACTIVE, contractVersion: 2 }), ['contract_mismatch']],
    [facts(DORMANT, 1), ['dormant_with_pause_starts']],
  ] as const)('refuses: %j', (input, violations) => {
    expect(decideDeactivation(input)).toEqual({ kind: 'refused', violations });
  });
});

describe('pausingInEffect (ticket writes, after the row lock)', () => {
  it('is true for ACTIVE and false for DORMANT', () => {
    expect(pausingInEffect(ACTIVE, { slaPausedAt: null })).toBe(true);
    expect(pausingInEffect(DORMANT, { slaPausedAt: null })).toBe(false);
  });
  it('refuses a missing gate or another contract with a 503', () => {
    expect(() => pausingInEffect(null, { slaPausedAt: null })).toThrow(
      SlaPauseGateUnavailableError,
    );
    expect(() => pausingInEffect({ ...ACTIVE, contractVersion: 2 }, { slaPausedAt: null })).toThrow(
      SlaPauseGateUnavailableError,
    );
  });
  it('refuses a ticket with a pause start under a DORMANT gate (I2)', () => {
    expect(() => pausingInEffect(DORMANT, { slaPausedAt: new Date() })).toThrow(
      SlaPauseInvariantError,
    );
  });
});

// ─── The service, against an in-memory gate scope ───

const T = new Date('2026-11-30T12:00:00.000Z');
const plus = (ms: number) => new Date(T.getTime() + ms);

type World = {
  gate: SlaPauseGate | null;
  /** Running pauses; also what facts() counts. */
  pauses: RunningPause[];
  unstampedPending: number;
  log: string[];
  /** 'commitReplyLost': the transaction commits, then the caller sees an error. */
  failAt?: 'stamp' | 'setGate' | 'endPause' | 'commitReplyLost';
  /** The gate's stored instants (ISO), as readGateRecord returns them. */
  activatedAt?: string | null;
  deactivatedAt?: string | null;
  readBackFails?: boolean;
};

function pause(id: string, pausedAt: Date, overrides: Partial<RunningPause> = {}): RunningPause {
  return {
    id,
    organizationId: '00000000-0000-4000-8000-000000000001',
    status: 'PENDING',
    resolutionDueAt: plus(10 * 60_000),
    resolutionBreachedAt: null,
    slaPausedAt: pausedAt,
    slaPausedMs: 0,
    ...overrides,
  };
}

/**
 * A fake repository: each withGateLock call works on a copy of the world and only replaces it
 * if `fn` returns, as a transaction commits or rolls back.
 */
function fakeRepository(world: World): SlaPauseGateRepository {
  return {
    async withGateLock(fn) {
      const draft: World = structuredClone(world);
      draft.log = [];
      const scope: GateScope = {
        facts: () => {
          draft.log.push('facts');
          return Promise.resolve({
            gate: draft.gate,
            pausedTickets: draft.pauses.length,
            unstampedPendingTickets: draft.unstampedPending,
          });
        },
        stampPendingTickets: (at) => {
          draft.log.push(`stamp@${at.toISOString()}`);
          if (draft.failAt === 'stamp') return Promise.reject(new Error('stamp failed'));
          const n = draft.unstampedPending;
          for (let i = 0; i < n; i++) draft.pauses.push(pause(`new-${i}`, at));
          draft.unstampedPending = 0;
          return Promise.resolve(n);
        },
        runningPauses: () => Promise.resolve(structuredClone(draft.pauses)),
        endPause: (ticket, changes) => {
          draft.log.push(`end ${ticket.id} ${JSON.stringify(changes)}`);
          if (draft.failAt === 'endPause') return Promise.reject(new Error('end failed'));
          draft.pauses = draft.pauses.filter((p) => p.id !== ticket.id);
          return Promise.resolve();
        },
        setGate: (from, to, at) => {
          draft.log.push(`gate ${from}->${to}@${at.toISOString()}`);
          if (draft.failAt === 'setGate' || draft.gate?.state !== from) {
            return Promise.reject(new Error('gate update changed 0 rows'));
          }
          draft.gate = { ...draft.gate, state: to };
          if (to === 'ACTIVE') draft.activatedAt = at.toISOString();
          else draft.deactivatedAt = at.toISOString();
          return Promise.resolve();
        },
      };
      const result = await fn(scope);
      const log = draft.log;
      Object.assign(world, draft, { log: [...world.log, ...log] });
      if (world.failAt === 'commitReplyLost') throw new Error('connection lost during COMMIT');
      return result;
    },
    readGateRecord: () =>
      world.readBackFails
        ? Promise.reject(new Error('database unreachable'))
        : Promise.resolve(
            world.gate && {
              ...world.gate,
              activatedAt: world.activatedAt ?? null,
              deactivatedAt: world.deactivatedAt ?? null,
            },
          ),
    readFacts: () =>
      Promise.resolve({
        gate: world.gate,
        pausedTickets: world.pauses.length,
        unstampedPendingTickets: world.unstampedPending,
      }),
  };
}

const silentLogger = () =>
  ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) as unknown as Logger & {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
  };

function service(world: World, now: () => Date = () => T) {
  const logger = silentLogger();
  const clock = { now: vi.fn(now) };
  return {
    logger,
    clock,
    gate: createSlaPauseGateService({ repository: fakeRepository(world), clock, logger }),
  };
}

describe('activation', () => {
  it('stamps every unstamped PENDING ticket and the gate with one injected-clock instant', async () => {
    const world: World = { gate: DORMANT, pauses: [], unstampedPending: 3, log: [] };
    const { gate, clock } = service(world);
    expect(await gate.activate()).toEqual({ kind: 'activated', at: T, stampedTickets: 3 });
    expect(clock.now).toHaveBeenCalledTimes(1);
    expect(world.gate).toEqual(ACTIVE);
    expect(world.pauses.map((p) => p.slaPausedAt)).toEqual([T, T, T]);
    expect(world.log).toEqual([
      'facts',
      `stamp@${T.toISOString()}`,
      `gate DORMANT->ACTIVE@${T.toISOString()}`,
    ]);
  });

  it('is a no-op when already ACTIVE and consistent, writing nothing', async () => {
    const world: World = { gate: ACTIVE, pauses: [pause('a', T)], unstampedPending: 0, log: [] };
    const before = structuredClone(world);
    const { gate } = service(world);
    expect(await gate.activate()).toEqual({ kind: 'noop', reason: 'already_active' });
    expect({ ...world, log: [] }).toEqual({ ...before, log: [] });
  });

  it.each(['stamp', 'setGate'] as const)(
    'leaves the gate and every ticket unchanged when %s fails',
    async (failAt) => {
      const world: World = { gate: DORMANT, pauses: [], unstampedPending: 2, log: [], failAt };
      const { gate } = service(world);
      await expect(gate.activate()).rejects.toThrow();
      expect(world.gate).toEqual(DORMANT);
      expect(world.pauses).toEqual([]);
      expect(world.unstampedPending).toBe(2);
    },
  );

  it('refuses a DORMANT gate with pause starts, writing nothing', async () => {
    const world: World = { gate: DORMANT, pauses: [pause('a', T)], unstampedPending: 0, log: [] };
    const { gate } = service(world);
    expect(await gate.activate()).toEqual({
      kind: 'refused',
      violations: ['dormant_with_pause_starts'],
    });
    expect(world.gate).toEqual(DORMANT);
    expect(world.log).toEqual(['facts']);
  });
});

describe('deactivation', () => {
  it('ends every running pause at one captured instant, then the gate at the same instant', async () => {
    // Paused 60 s and 90 s before T; the clock would move between calls if asked again.
    let tick = 0;
    const world: World = {
      gate: ACTIVE,
      pauses: [pause('a', plus(-60_000)), pause('b', plus(-90_000), { slaPausedMs: 1_000 })],
      unstampedPending: 0,
      log: [],
    };
    const { gate, clock } = service(world, () => plus(tick++ * 1_000));
    const outcome = await gate.deactivate();

    expect(clock.now).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({
      kind: 'deactivated',
      at: T,
      endedPauses: 2,
      unstampedPendingTickets: 0,
    });
    const due = plus(10 * 60_000);
    expect(world.log).toEqual([
      'facts',
      `end a ${JSON.stringify({ slaPausedAt: null, slaPausedMs: 60_000, resolutionDueAt: new Date(due.getTime() + 60_000) })}`,
      `end b ${JSON.stringify({ slaPausedAt: null, slaPausedMs: 91_000, resolutionDueAt: new Date(due.getTime() + 90_000) })}`,
      `gate ACTIVE->DORMANT@${T.toISOString()}`,
      'facts',
    ]);
    expect(world.gate).toEqual(DORMANT);
    expect(world.pauses).toEqual([]);
  });

  it('never moves the due date of a breached ticket, but still banks its pause', async () => {
    const world: World = {
      gate: ACTIVE,
      pauses: [pause('a', plus(-60_000), { resolutionBreachedAt: plus(-120_000) })],
      unstampedPending: 0,
      log: [],
    };
    const { gate } = service(world);
    await gate.deactivate();
    expect(world.log[1]).toBe(
      `end a ${JSON.stringify({ slaPausedAt: null, slaPausedMs: 60_000 })}`,
    );
  });

  it('leaves everything unchanged when ending a pause fails part-way', async () => {
    const world: World = {
      gate: ACTIVE,
      pauses: [pause('a', plus(-60_000)), pause('b', plus(-30_000))],
      unstampedPending: 0,
      log: [],
      failAt: 'endPause',
    };
    const before = structuredClone(world.pauses);
    const { gate } = service(world);
    await expect(gate.deactivate()).rejects.toThrow('end failed');
    expect(world.gate).toEqual(ACTIVE);
    expect(world.pauses).toEqual(before);
  });

  it('is a no-op on a consistent DORMANT gate', async () => {
    const world: World = { gate: DORMANT, pauses: [], unstampedPending: 4, log: [] };
    const { gate, clock } = service(world);
    expect(await gate.deactivate()).toEqual({ kind: 'noop', reason: 'already_dormant' });
    expect(clock.now).not.toHaveBeenCalled();
  });
});

describe('startup action: awaited to the end, outcome settled by reading the gate back', () => {
  it('does nothing for "none"', async () => {
    const world: World = { gate: ACTIVE, pauses: [], unstampedPending: 2, log: [] };
    const { gate } = service(world);
    expect(await gate.runStartupAction('none')).toEqual({ kind: 'skipped' });
    expect(world.log).toEqual([]);
  });

  it('reports a completed action', async () => {
    const world: World = { gate: DORMANT, pauses: [], unstampedPending: 1, log: [] };
    const { gate, logger } = service(world);
    expect(await gate.runStartupAction('activate')).toEqual({
      kind: 'done',
      outcome: { kind: 'activated', at: T, stampedTickets: 1 },
    });
    expect(logger.info).toHaveBeenCalledTimes(1);
  });

  it('logs a refusal as an error', async () => {
    const world: World = { gate: null, pauses: [], unstampedPending: 0, log: [] };
    const { gate, logger } = service(world);
    expect(await gate.runStartupAction('deactivate')).toEqual({
      kind: 'done',
      outcome: { kind: 'refused', violations: ['gate_missing'] },
    });
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('a failure after choosing its instant that rolled back reads back as not committed', async () => {
    const world: World = {
      gate: DORMANT,
      pauses: [],
      unstampedPending: 1,
      log: [],
      failAt: 'setGate',
    };
    const { gate, logger } = service(world);
    expect(await gate.runStartupAction('activate')).toEqual({
      kind: 'failed',
      committed: 'not_committed',
    });
    expect(world.gate).toEqual(DORMANT);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('a lost COMMIT reply whose change did commit reads back as committed (its exact instant)', async () => {
    const world: World = {
      gate: DORMANT,
      pauses: [],
      unstampedPending: 1,
      log: [],
      failAt: 'commitReplyLost',
    };
    const { gate } = service(world);
    expect(await gate.runStartupAction('activate')).toEqual({
      kind: 'failed',
      committed: 'committed',
    });
    expect(world.gate).toEqual(ACTIVE);
    expect(world.activatedAt).toBe(T.toISOString());
  });

  it('the same state committed by someone else, at another instant, is not this attempt', async () => {
    // This attempt rolls back; meanwhile another instance's activation (one second earlier)
    // is what the gate shows. Only this attempt's own instant counts as "committed".
    const world: World = {
      gate: DORMANT,
      pauses: [],
      unstampedPending: 1,
      log: [],
      failAt: 'setGate',
    };
    const repository = fakeRepository(world);
    const gate = createSlaPauseGateService({
      repository: {
        ...repository,
        readGateRecord: () =>
          Promise.resolve({
            ...ACTIVE,
            activatedAt: plus(-1_000).toISOString(),
            deactivatedAt: null,
          }),
      },
      clock: { now: () => T },
      logger: silentLogger(),
    });
    expect(await gate.runStartupAction('activate')).toEqual({
      kind: 'failed',
      committed: 'not_committed',
    });
  });

  it('cannot read the gate back: reports unknown, and still resolves (the instance keeps serving)', async () => {
    const world: World = {
      gate: DORMANT,
      pauses: [],
      unstampedPending: 1,
      log: [],
      failAt: 'setGate',
      readBackFails: true,
    };
    const { gate, logger } = service(world);
    expect(await gate.runStartupAction('activate')).toEqual({
      kind: 'failed',
      committed: 'unknown',
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('a failure before choosing an instant (e.g. a lock timeout) is reported as not attempted', async () => {
    const world: World = { gate: DORMANT, pauses: [], unstampedPending: 1, log: [] };
    const repository = fakeRepository(world);
    const failing = createSlaPauseGateService({
      repository: {
        ...repository,
        withGateLock: () => Promise.reject(new Error('canceling statement due to lock timeout')),
      },
      clock: { now: () => T },
      logger: silentLogger(),
    });
    expect(await failing.runStartupAction('activate')).toEqual({
      kind: 'failed',
      committed: 'not_attempted',
    });
  });
});

describe('invariant check', () => {
  it('logs every broken invariant and repairs nothing', async () => {
    const world: World = { gate: ACTIVE, pauses: [], unstampedPending: 2, log: [] };
    const { gate, logger } = service(world);
    expect(await gate.checkInvariants()).toEqual(['active_with_unstamped_pending']);
    expect(world.log).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ violations: ['active_with_unstamped_pending'] }),
      expect.stringContaining('nothing was repaired'),
    );
  });
});
