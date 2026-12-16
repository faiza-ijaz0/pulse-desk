import { randomUUID } from 'node:crypto';
import { currentDbContext, dbContext, runWithDbContext, type Database } from '@pulsedesk/db';
import { describe, expect, it } from 'vitest';
import { createJobRepository } from '../src/lib/jobs/job.repository.ts';
import { createLogger } from '../src/lib/logger.ts';
import type { AutoCloseRepository } from '../src/modules/auto-close/auto-close.repository.ts';
import { createAutoCloseService } from '../src/modules/auto-close/auto-close.service.ts';
import type { SessionCleanupRepository } from '../src/modules/session-cleanup/session-cleanup.repository.ts';
import { createSessionCleanupService } from '../src/modules/session-cleanup/session-cleanup.service.ts';
import type {
  GateScope,
  SlaPauseGateRepository,
} from '../src/modules/sla/sla-pause-gate.repository.ts';
import { createSlaPauseGateService } from '../src/modules/sla/sla-pause-gate.service.ts';
import type {
  LockedSlaTicket,
  SlaSweepRepository,
  SweepCandidate,
} from '../src/modules/sla/sla-sweep.repository.ts';
import { createSlaSweepService } from '../src/modules/sla/sla-sweep.service.ts';

/**
 * The database context of background work (Phase 3, M2.5), with in-memory repositories: each
 * records the context its database step runs in. "system:x" is a system operation,
 * "tenant:<org>" a tenant context without a user, "none" no context.
 */
const describeContext = (): string => {
  const c = currentDbContext();
  if (c.kind === 'system') return `system:${c.operation}`;
  if (c.kind === 'tenant') return `tenant:${c.organizationId}${c.userId ? `/${c.userId}` : ''}`;
  if (c.kind === 'user') return `user:${c.userId}`;
  return 'none';
};

const logger = createLogger({ level: 'silent', version: 'test' });
const clock = { now: () => new Date('2026-12-11T12:00:00Z') };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const ORG_A = '0a000000-0000-4000-8000-00000000000a';
const ORG_B = '0b000000-0000-4000-8000-00000000000b';

const quietTicket: LockedSlaTicket = {
  status: 'OPEN',
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
  firstResponseDueAt: null,
  resolutionDueAt: null,
  firstRespondedAt: null,
  solvedAt: null,
  closedAt: null,
  firstResponseBreachedAt: null,
  resolutionBreachedAt: null,
  slaPausedAt: null,
  slaPausedMs: 0,
};

function sweepRepository(candidates: SweepCandidate[], seen: string[], delayMs = 0) {
  let served = false;
  const repository: SlaSweepRepository = {
    findCandidates() {
      seen.push(`findCandidates ${describeContext()}`);
      const batch = served ? [] : candidates;
      served = true;
      return Promise.resolve(batch);
    },
    async withLockedTicket(candidate, fn) {
      await pause(delayMs);
      seen.push(`lock ${candidate.id} ${describeContext()}`);
      return fn({
        ticket: quietTicket,
        hasBreachEvent: () => Promise.resolve(false),
        addBreachEvent: () => Promise.resolve(),
        markBreached: () => Promise.resolve(false),
      });
    },
  };
  return repository;
}

const candidate = (id: string, organizationId: string): SweepCandidate => ({
  id,
  organizationId,
  dueAt: '2026-12-10 00:00:00',
});

describe('SLA sweep', () => {
  it('discovers as sla-sweep-discovery, and works on each ticket in its own organization', async () => {
    const seen: string[] = [];
    const service = createSlaSweepService({
      repository: sweepRepository([candidate('t1', ORG_A), candidate('t2', ORG_B)], seen),
      clock,
      timeSource: {
        now: () => {
          seen.push(`time ${describeContext()}`);
          return Promise.resolve(clock.now());
        },
      },
      logger,
      batchSize: 10,
    });
    const result = await service.sweep();
    expect(result).toMatchObject({ checked: 2, failed: 0 });
    expect(seen).toEqual([
      'time system:sla-sweep-discovery',
      'findCandidates system:sla-sweep-discovery',
      `lock t1 tenant:${ORG_A}`,
      `lock t2 tenant:${ORG_B}`,
      'findCandidates system:sla-sweep-discovery', // the second target
    ]);
    expect(currentDbContext().kind).toBe('none');
  });

  it('a candidate whose organization ID is not a UUID fails alone: no lock, no tenant context', async () => {
    const seen: string[] = [];
    const service = createSlaSweepService({
      repository: sweepRepository([candidate('bad', "x' OR '1'='1"), candidate('t1', ORG_A)], seen),
      clock,
      logger,
      batchSize: 10,
    });
    const result = await service.sweep();
    expect(result).toMatchObject({ checked: 2, failed: 1 });
    expect(seen.filter((s) => s.startsWith('lock'))).toEqual([`lock t1 tenant:${ORG_A}`]);
  });

  it('refuses to start inside a tenant context (a sweep never inherits a request`s scope)', async () => {
    const service = createSlaSweepService({
      repository: sweepRepository([], []),
      clock,
      logger,
      batchSize: 10,
    });
    await expect(
      runWithDbContext(dbContext.tenant(ORG_A, null), () => service.sweep()),
    ).rejects.toThrow(/tenant context cannot switch to a system context/);
  });
});

describe('auto-close', () => {
  function repository(seen: string[]): AutoCloseRepository {
    let served = false;
    return {
      findCandidates() {
        seen.push(`findCandidates ${describeContext()}`);
        const batch = served
          ? []
          : [
              { id: 'c1', organizationId: ORG_B, solvedAt: '2026-12-01 00:00:00' },
              { id: 'c2', organizationId: 'not-a-uuid', solvedAt: '2026-12-01 00:00:00' },
            ];
        served = true;
        return Promise.resolve(batch);
      },
      async withLockedTicket(c, fn) {
        seen.push(`lock ${c.id} ${describeContext()}`);
        return fn({
          ticket: {
            status: 'SOLVED',
            solvedAt: new Date(0),
            closedAt: null,
            updatedAt: new Date(0),
          },
          settings: { autoCloseEnabled: true, autoCloseAfterMinutes: 1 },
          close: () => {
            seen.push(`close ${describeContext()}`);
            return Promise.resolve(true);
          },
        });
      },
    };
  }

  it('discovers as auto-close-discovery; closes in the ticket`s tenant; a bad ID fails alone', async () => {
    const seen: string[] = [];
    const service = createAutoCloseService({
      repository: repository(seen),
      clock,
      logger,
      batchSize: 10,
    });
    expect(await service.sweep()).toMatchObject({ checked: 2, closed: 1, failed: 1 });
    expect(seen).toEqual([
      'findCandidates system:auto-close-discovery',
      `lock c1 tenant:${ORG_B}`,
      `close tenant:${ORG_B}`,
    ]);
    expect(currentDbContext().kind).toBe('none');
  });
});

describe('session cleanup', () => {
  it('deletes as session-cleanup, batch after batch', async () => {
    const seen: string[] = [];
    let calls = 0;
    const repository: SessionCleanupRepository = {
      deleteEndedBatch: () => {
        seen.push(describeContext());
        return Promise.resolve(++calls === 1 ? 2 : 0);
      },
    };
    const service = createSessionCleanupService({
      repository,
      clock,
      retentionDays: 30,
      idleTimeoutMinutes: 60,
      batchSize: 2,
    });
    expect(await service.cleanup({ shouldStop: () => false })).toMatchObject({ deleted: 2 });
    expect(seen).toEqual(['system:session-cleanup', 'system:session-cleanup']);
  });
});

describe('SLA pause gate', () => {
  const facts = {
    gate: { state: 'DORMANT' as const, contractVersion: 1 },
    pausedTickets: 0,
    unstampedPendingTickets: 0,
  };

  function gateRepository(seen: string[], failStamping: boolean): SlaPauseGateRepository {
    const scope: GateScope = {
      facts: () => Promise.resolve(facts),
      stampPendingTickets: () => {
        seen.push(`stamp ${describeContext()}`);
        return failStamping ? Promise.reject(new Error('lock timeout')) : Promise.resolve(0);
      },
      runningPauses: () => Promise.resolve([]),
      endPause: () => Promise.resolve(),
      setGate: () => Promise.resolve(),
    };
    const withGateLock = <T>(fn: (scope: GateScope) => Promise<T>): Promise<T> => {
      seen.push(`lock ${describeContext()}`);
      return fn(scope);
    };
    return {
      withGateLock,
      readFacts: () => {
        seen.push(`facts ${describeContext()}`);
        return Promise.resolve(facts);
      },
      readGateRecord: () => {
        seen.push(`read back ${describeContext()}`);
        return Promise.resolve(null);
      },
    };
  }

  it('the startup action, its read-back after a failure, and the invariant check: sla-pause-gate', async () => {
    const seen: string[] = [];
    const service = createSlaPauseGateService({
      repository: gateRepository(seen, true),
      clock,
      logger,
    });
    expect(await service.runStartupAction('activate')).toEqual({
      kind: 'failed',
      committed: 'not_committed',
    });
    await service.checkInvariants();
    expect(seen).toEqual([
      'lock system:sla-pause-gate',
      'stamp system:sla-pause-gate',
      'read back system:sla-pause-gate',
      'facts system:sla-pause-gate',
    ]);
    expect(currentDbContext().kind).toBe('none');
  });

  it('activate and deactivate, called directly, run as sla-pause-gate too', async () => {
    const seen: string[] = [];
    const service = createSlaPauseGateService({
      repository: gateRepository(seen, false),
      clock,
      logger,
    });
    expect((await service.activate()).kind).toBe('activated');
    expect(seen).toEqual(['lock system:sla-pause-gate', 'stamp system:sla-pause-gate']);
  });
});

describe('job store', () => {
  /** A client whose every statement records its context, then fails (the content is not under test). */
  function recordingDb(seen: string[]): Database {
    const statement = (name: string) => () => {
      seen.push(`${name} ${describeContext()}`);
      return Promise.reject(new Error('not a database'));
    };
    const tx = {
      $queryRaw: statement('$queryRaw'),
      $executeRaw: statement('$executeRaw'),
      $queryRawUnsafe: statement('$queryRawUnsafe'),
      $executeRawUnsafe: statement('$executeRawUnsafe'),
    };
    return {
      ...tx,
      $transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
      jobSchedule: { createMany: statement('jobSchedule.createMany') },
    } as unknown as Database;
  }

  it('every store method runs as the system operation jobs, and leaves no context behind', async () => {
    const seen: string[] = [];
    const store = createJobRepository(recordingDb(seen));
    const calls = [
      () => store.probe(),
      () => store.seed([{ name: 'sla-sweep', firstRunDelayMs: 1_000 }]),
      () => store.readSchedules(['sla-sweep']),
      () => store.claim({ name: 'sla-sweep', workerId: randomUUID(), leaseMs: 120_000 }),
      () => store.heartbeat({ name: 'sla-sweep', fence: 1, workerId: randomUUID(), leaseMs: 1 }),
      () =>
        store.finish({
          name: 'sla-sweep',
          fence: 1,
          runId: randomUUID(),
          outcome: 'succeeded',
          nextRunDelayMs: 1_000,
          durationMs: 1,
          summary: null,
          errorCode: null,
        }),
      () => store.prune({ retentionDays: 14, batchSize: 10 }),
      () => store.recentRunCounts(['sla-sweep']),
    ];
    for (const call of calls) {
      await call().catch(() => undefined);
      expect(currentDbContext().kind).toBe('none'); // the caller's own context, back
    }
    expect(seen.length).toBeGreaterThanOrEqual(calls.length);
    expect(seen.every((s) => s.endsWith(' system:jobs'))).toBe(true);
  });

  it('from inside another system operation, a store call is refused (jobs never nest in jobs` bodies)', async () => {
    const store = createJobRepository(recordingDb([]));
    await expect(
      runWithDbContext(dbContext.system('sla-sweep-discovery'), () => store.readSchedules(['x'])),
    ).rejects.toThrow(/cannot switch to another system operation/);
  });
});

describe('concurrency and cleanup', () => {
  it('a sweep, an auto-close run and a session cleanup at once: each keeps its own contexts', async () => {
    const sweepSeen: string[] = [];
    const cleanupSeen: string[] = [];
    const sweep = createSlaSweepService({
      repository: sweepRepository(
        [candidate('t1', ORG_A), candidate('t2', ORG_B), candidate('t3', ORG_A)],
        sweepSeen,
        3,
      ),
      clock,
      logger,
      batchSize: 10,
    });
    const cleanup = createSessionCleanupService({
      repository: {
        deleteEndedBatch: async () => {
          await pause(2);
          cleanupSeen.push(describeContext());
          return 0;
        },
      },
      clock,
      retentionDays: 30,
      idleTimeoutMinutes: 60,
      batchSize: 10,
    });
    await Promise.all([sweep.sweep(), cleanup.cleanup({ shouldStop: () => false }), sweep.sweep()]);
    expect(cleanupSeen).toEqual(['system:session-cleanup']);
    expect(sweepSeen.filter((s) => s.startsWith('lock'))).toEqual([
      `lock t1 tenant:${ORG_A}`,
      `lock t2 tenant:${ORG_B}`,
      `lock t3 tenant:${ORG_A}`,
    ]);
    expect(
      sweepSeen.filter((s) => s.startsWith('find')).every((s) => s.endsWith('discovery')),
    ).toBe(true);
    expect(currentDbContext().kind).toBe('none');
  });

  it('a failing ticket ends its tenant context: the next ticket and the next discovery are unaffected', async () => {
    const seen: string[] = [];
    const base = sweepRepository([candidate('t1', ORG_A), candidate('t2', ORG_B)], seen);
    const service = createSlaSweepService({
      repository: {
        ...base,
        withLockedTicket: async (c, fn) => {
          if (c.id === 't1') {
            seen.push(`lock t1 ${describeContext()}`);
            throw new Error('deadlock');
          }
          return base.withLockedTicket(c, fn);
        },
      },
      clock,
      logger,
      batchSize: 10,
    });
    expect(await service.sweep()).toMatchObject({ checked: 2, failed: 1 });
    expect(seen).toEqual([
      'findCandidates system:sla-sweep-discovery',
      `lock t1 tenant:${ORG_A}`,
      `lock t2 tenant:${ORG_B}`,
      'findCandidates system:sla-sweep-discovery',
    ]);
  });
});
