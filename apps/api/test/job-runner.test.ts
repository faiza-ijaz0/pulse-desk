import { Prisma, currentDbContext, dbContext, runWithDbContext } from '@pulsedesk/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../src/lib/logger.ts';
import type { PeriodicRunOptions } from '../src/lib/periodic-job.ts';
import {
  createJobRunner,
  failureBackoffMs,
  firstRunDelayMs,
  jobTiming,
  type DurableJobDefinition,
  type JobRunReport,
} from '../src/lib/jobs/job-runner.ts';
import {
  asJobsOperation,
  type ClaimResult,
  type FinishInput,
  type JobStore,
} from '../src/lib/jobs/job.repository.ts';
import { captureLogs } from './helpers.ts';

// The durable runner against an in-memory store with the repository's lease rules, under fake
// timers: the "database clock" and the monotonic clock are both Date.now(), which the fake
// timers control.

const T = jobTiming(120); // lease 120 s, heartbeat 15 s, stop 75 s after a confirmed send
const INTERVAL = 60_000;
const WORKER = '00000000-0000-4000-8000-00000000aaaa';
const OTHER = '00000000-0000-4000-8000-00000000bbbb';

type Row = {
  nextRunAt: number;
  fence: number;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  currentRunId: string | null;
  consecutiveFailures: number;
};

function fakeStore(names: string[], { due = true }: { due?: boolean } = {}) {
  const rows = new Map<string, Row>();
  for (const name of names) {
    rows.set(name, {
      nextRunAt: due ? Date.now() - 1 : Date.now() + 10 * INTERVAL,
      fence: 0,
      leaseOwner: null,
      leaseExpiresAt: null,
      currentRunId: null,
      consecutiveFailures: 0,
    });
  }
  let runs = 0;
  const finished: FinishInput[] = [];
  const claims: string[] = [];
  const heartbeats: { name: string; fence: number }[] = [];
  const reads: number[] = [];

  const store: JobStore = {
    probe: () => Promise.resolve(),
    seed: () => Promise.resolve(),
    readSchedules(list) {
      reads.push(Date.now());
      return Promise.resolve({
        now: new Date(Date.now()),
        schedules: list.flatMap((name) => {
          const r = rows.get(name);
          return r
            ? [
                {
                  name,
                  nextRunAt: new Date(r.nextRunAt),
                  fence: r.fence,
                  leaseOwner: r.leaseOwner,
                  leaseExpiresAt: r.leaseExpiresAt === null ? null : new Date(r.leaseExpiresAt),
                  currentRunId: r.currentRunId,
                  lastStartedAt: null,
                  lastFinishedAt: null,
                  lastSucceededAt: null,
                  lastFailedAt: null,
                  lastStatus: null,
                  lastErrorCode: null,
                  consecutiveFailures: r.consecutiveFailures,
                },
              ]
            : [];
        }),
      });
    },
    claim({ name, workerId, leaseMs }): Promise<ClaimResult> {
      claims.push(name);
      const r = rows.get(name);
      if (!r) return Promise.resolve({ kind: 'busy' });
      const now = Date.now();
      if (r.leaseExpiresAt !== null && r.leaseExpiresAt > now)
        return Promise.resolve({ kind: 'held' });
      if (r.nextRunAt > now) return Promise.resolve({ kind: 'not_due' });
      const recoveredAbandoned = r.currentRunId !== null;
      if (recoveredAbandoned) r.consecutiveFailures++;
      r.fence++;
      r.leaseOwner = workerId;
      r.leaseExpiresAt = now + leaseMs;
      r.currentRunId = `run-${++runs}`;
      return Promise.resolve({
        kind: 'claimed',
        runId: r.currentRunId,
        fence: r.fence,
        attempt: r.consecutiveFailures + 1,
        recoveredAbandoned,
      });
    },
    heartbeat({ name, fence, workerId, leaseMs }) {
      heartbeats.push({ name, fence });
      const r = rows.get(name)!;
      const now = Date.now();
      if (r.fence !== fence || r.leaseOwner !== workerId || (r.leaseExpiresAt ?? 0) <= now) {
        return Promise.resolve(false);
      }
      r.leaseExpiresAt = now + leaseMs;
      return Promise.resolve(true);
    },
    finish(input) {
      const r = rows.get(input.name)!;
      if (r.fence !== input.fence || r.currentRunId !== input.runId) {
        return Promise.resolve('lease_lost' as const);
      }
      finished.push(input);
      r.leaseOwner = null;
      r.leaseExpiresAt = null;
      r.currentRunId = null;
      r.nextRunAt = Date.now() + input.nextRunDelayMs;
      if (input.outcome === 'succeeded') r.consecutiveFailures = 0;
      if (input.outcome === 'failed') r.consecutiveFailures++;
      return Promise.resolve('recorded' as const);
    },
    prune: () => Promise.resolve(0),
    recentRunCounts: () => Promise.resolve([]),
  };
  /** Another instance takes the lease over (after expiry), as its claim would. */
  function takeOver(name: string) {
    const r = rows.get(name)!;
    r.fence++;
    r.leaseOwner = OTHER;
    r.leaseExpiresAt = Date.now() + T.leaseMs;
    r.currentRunId = `other-${r.fence}`;
  }
  return { store, rows, finished, claims, heartbeats, reads, takeOver };
}

/** A job whose runs the test finishes by hand. */
function manualJob(name: string, intervalMs: number | null = INTERVAL) {
  const runs: {
    options: PeriodicRunOptions;
    finish: (report?: JobRunReport) => void;
    fail: (error: unknown) => void;
  }[] = [];
  const definition: DurableJobDefinition = {
    name,
    label: name,
    intervalMs,
    run: vi.fn(
      (options: PeriodicRunOptions) =>
        new Promise<JobRunReport>((resolve, reject) => {
          runs.push({
            options,
            finish: (report = { fields: { checked: 1 }, notable: false }) => resolve(report),
            fail: reject,
          });
        }),
    ),
  };
  return { definition, runs };
}

function runner(
  store: JobStore,
  definitions: DurableJobDefinition[],
  logger = createLogger({ level: 'silent', version: 'test' }),
) {
  return createJobRunner({
    store,
    definitions,
    logger,
    timing: T,
    workerId: WORKER,
    monotonicNow: () => Date.now(),
    random: () => 0.5, // no jitter: 0.9 + 0.2 × 0.5 = 1
    initialDelayMs: 1_000,
  });
}

const FIRST_TICK = 1_500; // initialDelayMs + random × 1000

let unhandled: unknown[];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-09T12:00:00Z') });
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
});

afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
  vi.useRealTimers();
  expect(unhandled).toEqual([]);
});

describe('jobTiming and backoff', () => {
  it('derives a 15 s heartbeat and a stop 75 s after a confirmed send from a 120 s lease', () => {
    expect(T).toMatchObject({ leaseMs: 120_000, heartbeatMs: 15_000, safetyMarginMs: 45_000 });
    expect(T.leaseMs - T.safetyMarginMs).toBe(75_000);
    expect(T.stuckAfterMs).toBe(240_000);
    expect(jobTiming(600)).toMatchObject({ heartbeatMs: 75_000, safetyMarginMs: 225_000 });
  });

  it('backs off 30 s, 60 s, … with ±10 % jitter, never beyond the interval', () => {
    const none = () => 0.5;
    expect(failureBackoffMs(1, 300_000, none)).toBe(30_000);
    expect(failureBackoffMs(2, 300_000, none)).toBe(60_000);
    expect(failureBackoffMs(3, 300_000, none)).toBe(120_000);
    expect(failureBackoffMs(9, 300_000, none)).toBe(300_000);
    expect(failureBackoffMs(2, 60_000, none)).toBe(60_000);
    expect(failureBackoffMs(1, 300_000, () => 0)).toBe(27_000);
    expect(failureBackoffMs(1, 300_000, () => 1)).toBe(33_000);
    expect(failureBackoffMs(5, 60_000, () => 1)).toBe(60_000); // jitter never exceeds it
    expect(failureBackoffMs(1, 500, none)).toBe(1_000); // at least a second
  });

  it('runs a new schedule row soon after startup, but not before its first interval', () => {
    expect(firstRunDelayMs(60_000)).toBe(30_000);
    expect(firstRunDelayMs(10_000)).toBe(10_000);
  });
});

describe('durable job runner', () => {
  it('claims a due job on the first tick (restart catch-up), records success, waits an interval', async () => {
    const fake = fakeStore(['sla-sweep']);
    const { definition, runs } = manualJob('sla-sweep');
    const r = runner(fake.store, [definition]);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK);
    expect(runs).toHaveLength(1);
    expect(r.localState('sla-sweep')).toEqual({ running: true, stuck: false });

    runs[0]!.finish({ fields: { checked: 3, note: 'x' }, notable: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.finished[0]).toMatchObject({
      outcome: 'succeeded',
      nextRunDelayMs: INTERVAL,
      summary: { checked: 3 }, // text never stored
      errorCode: null,
    });
    expect(r.localState('sla-sweep').running).toBe(false);

    await vi.advanceTimersByTimeAsync(INTERVAL - 1);
    expect(runs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toHaveLength(2);
    runs[1]!.finish();
    await r.stop();
  });

  it('never claims a disabled job (interval 0 / off), even when its row is due', async () => {
    const fake = fakeStore(['session-cleanup', 'sla-sweep']);
    const cleanup = manualJob('session-cleanup', null);
    const sla = manualJob('sla-sweep');
    const r = runner(fake.store, [cleanup.definition, sla.definition]);
    r.start();
    await vi.advanceTimersByTimeAsync(10 * INTERVAL);
    expect(fake.claims).not.toContain('session-cleanup');
    expect(cleanup.runs).toHaveLength(0);
    sla.runs.forEach((run) => run.finish());
    await r.stop();
  });

  it('ticks single-flight: wake-ups during a slow tick queue one more tick, never a second at once', async () => {
    const fake = fakeStore(['sla-sweep'], { due: false });
    let releaseRead!: () => void;
    const read = fake.store.readSchedules.bind(fake.store);
    let inFlight = 0;
    let maxInFlight = 0;
    let slow = true;
    fake.store.readSchedules = async (names) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (slow) await new Promise<void>((resolve) => (releaseRead = resolve));
      inFlight--;
      return read(names);
    };
    const { definition } = manualJob('sla-sweep');
    const r = runner(fake.store, [definition]);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK);
    expect(inFlight).toBe(1);
    // Way past several max tick intervals while the read hangs: still one tick in flight.
    await vi.advanceTimersByTimeAsync(5 * T.maxTickMs);
    expect(maxInFlight).toBe(1);
    slow = false;
    releaseRead();
    await vi.advanceTimersByTimeAsync(0);
    expect(maxInFlight).toBe(1);
    await r.stop();
  });

  it('claims independent due jobs in the same tick; a slow job never delays another', async () => {
    const fake = fakeStore(['sla-sweep', 'auto-close']);
    const slow = manualJob('sla-sweep');
    const fast = manualJob('auto-close');
    const r = runner(fake.store, [slow.definition, fast.definition]);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK);
    expect(slow.runs).toHaveLength(1);
    expect(fast.runs).toHaveLength(1);

    fast.runs[0]!.finish();
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(fast.runs).toHaveLength(2); // ran again while the slow one is still going
    expect(slow.runs).toHaveLength(1);
    fast.runs[1]!.finish();
    slow.runs[0]!.finish();
    await r.stop();
  });

  it('a slow claim holds only its own tick; another job already running keeps going', async () => {
    const fake = fakeStore(['sla-sweep', 'auto-close']);
    const claim = fake.store.claim.bind(fake.store);
    let releaseClaim!: () => void;
    fake.store.claim = async (input) => {
      if (input.name === 'auto-close') {
        await new Promise<void>((resolve) => (releaseClaim = resolve));
      }
      return claim(input);
    };
    const sla = manualJob('sla-sweep');
    const close = manualJob('auto-close');
    const r = runner(fake.store, [sla.definition, close.definition]);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK);
    expect(sla.runs).toHaveLength(1); // started although auto-close's claim hangs
    sla.runs[0]!.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.finished).toHaveLength(1);
    releaseClaim();
    await vi.advanceTimersByTimeAsync(0);
    expect(close.runs).toHaveLength(1);
    close.runs[0]!.finish();
    await r.stop();
  });

  it('heartbeats every 15 s, one at a time, keeping the run going past its first deadline', async () => {
    const fake = fakeStore(['sla-sweep']);
    const { definition, runs } = manualJob('sla-sweep');
    const r = runner(fake.store, [definition]);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fake.heartbeats.length).toBe(20);
    expect(runs[0]!.options.shouldStop()).toBe(false); // confirmed heartbeats moved the deadline
    runs[0]!.finish();
    await r.stop();
  });

  it('sends no second heartbeat while one hangs', async () => {
    const fake = fakeStore(['sla-sweep']);
    let calls = 0;
    fake.store.heartbeat = () => {
      calls++;
      return new Promise<boolean>(() => undefined);
    };
    const { definition, runs } = manualJob('sla-sweep');
    const r = runner(fake.store, [definition]);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK + 5 * T.heartbeatMs);
    expect(calls).toBe(1);
    runs[0]!.finish();
    await r.stop();
  });

  it('stops at the next check once a heartbeat finds the lease taken over; the finish writes nothing', async () => {
    const logs = captureLogs();
    const logger = createLogger({ level: 'debug', version: 'test', destination: logs.stream });
    const fake = fakeStore(['sla-sweep']);
    const { definition, runs } = manualJob('sla-sweep');
    const r = runner(fake.store, [definition], logger);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK);
    fake.takeOver('sla-sweep'); // e.g. this process stalled past expiry and another claimed it
    await vi.advanceTimersByTimeAsync(T.heartbeatMs);
    expect(runs[0]!.options.shouldStop()).toBe(true);

    runs[0]!.finish({ fields: { checked: 1 }, notable: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.finished).toEqual([]); // stale completion refused
    expect(fake.rows.get('sla-sweep')!.leaseOwner).toBe(OTHER);
    expect(logs.lines.filter((l) => l.msg === 'job.lease_lost').map((l) => l.phase)).toEqual([
      'heartbeat',
      'finish',
    ]);
    await r.stop();
  });

  it('when heartbeat responses are lost, stops 75 s after the last confirmed send, not before', async () => {
    const fake = fakeStore(['sla-sweep']);
    const heartbeat = fake.store.heartbeat.bind(fake.store);
    let lose = false;
    // The database extends the lease, but the response never arrives (an error here).
    fake.store.heartbeat = async (input) => {
      const ok = await heartbeat(input);
      if (lose) throw new Error('connection reset');
      return ok;
    };
    const { definition, runs } = manualJob('sla-sweep');
    const r = runner(fake.store, [definition]);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK + T.heartbeatMs); // one confirmed beat
    const lastConfirmedSend = Date.now();
    lose = true;
    await vi.advanceTimersByTimeAsync(75_000 - 1);
    expect(runs[0]!.options.shouldStop()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(Date.now() - lastConfirmedSend).toBe(75_000);
    expect(runs[0]!.options.shouldStop()).toBe(true);

    // Interrupted, not lost: its fence still matches, so it releases the lease for a prompt rerun.
    runs[0]!.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.finished[0]).toMatchObject({ outcome: 'interrupted', nextRunDelayMs: 0 });
    // The lease was released (fence 1 recorded), so the next tick reclaims it at once (fence 2).
    expect(runs).toHaveLength(2);
    expect(fake.rows.get('sla-sweep')!.fence).toBe(2);
    runs[1]!.finish();
    await r.stop();
  });

  it('stays stopped after its deadline even if a late heartbeat then succeeds (event-loop stall)', async () => {
    const fake = fakeStore(['sla-sweep']);
    const heartbeat = fake.store.heartbeat.bind(fake.store);
    let hold: Promise<void> | undefined;
    fake.store.heartbeat = async (input) => {
      if (hold) await hold;
      return heartbeat(input);
    };
    const { definition, runs } = manualJob('sla-sweep');
    const r = runner(fake.store, [definition]);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK);
    let release!: () => void;
    hold = new Promise<void>((resolve) => (release = resolve));
    // Time jumps past the deadline with the heartbeat unanswered (as after a long stall).
    await vi.advanceTimersByTimeAsync(80_000);
    expect(runs[0]!.options.shouldStop()).toBe(true);
    hold = undefined;
    release(); // the late heartbeat succeeds now…
    await vi.advanceTimersByTimeAsync(0);
    expect(runs[0]!.options.shouldStop()).toBe(true); // …but the run does not resume
    runs[0]!.finish();
    await r.stop();
  });

  it('after a failure records the error code (never the message) and retries after backoff', async () => {
    const logs = captureLogs();
    const logger = createLogger({ level: 'info', version: 'test', destination: logs.stream });
    const fake = fakeStore(['auto-close']);
    const { definition, runs } = manualJob('auto-close', 300_000);
    const r = runner(fake.store, [definition], logger);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK);
    runs[0]!.fail(
      new Prisma.PrismaClientKnownRequestError('Key (id)=(secret-value) already exists', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.finished[0]).toMatchObject({
      outcome: 'failed',
      errorCode: 'P2002',
      nextRunDelayMs: 30_000,
    });
    expect(logs.text()).not.toContain('secret-value');

    await vi.advanceTimersByTimeAsync(30_000);
    expect(runs).toHaveLength(2);
    runs[1]!.fail(new Error('again'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.finished[1]).toMatchObject({ errorCode: 'UNHANDLED', nextRunDelayMs: 60_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    runs[2]!.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.rows.get('auto-close')!.consecutiveFailures).toBe(0);
    await r.stop();
  });

  it('survives rejections everywhere without an unhandled rejection, and keeps ticking', async () => {
    const fake = fakeStore(['a-job', 'b-job', 'c-job']);
    const read = fake.store.readSchedules.bind(fake.store);
    let readFailures = 1;
    fake.store.readSchedules = (names) =>
      readFailures-- > 0 ? Promise.reject(new Error('read down')) : read(names);
    const claim = fake.store.claim.bind(fake.store);
    fake.store.claim = (input) =>
      input.name === 'c-job' ? Promise.reject(new Error('claim down')) : claim(input);
    fake.store.finish = () => Promise.reject(new Error('finish down'));
    const throwing: DurableJobDefinition = {
      name: 'a-job',
      label: 'a',
      intervalMs: INTERVAL,
      run: () => {
        throw new Error('synchronous throw');
      },
    };
    const rejecting: DurableJobDefinition = {
      name: 'b-job',
      label: 'b',
      intervalMs: INTERVAL,
      run: () => Promise.reject(new Error('async rejection')),
    };
    const c = manualJob('c-job');
    const r = runner(fake.store, [throwing, rejecting, c.definition]);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK);
    expect(r.lastTickErrorCode()).toBe('UNHANDLED');
    await vi.advanceTimersByTimeAsync(T.tickRetryMs);
    expect(r.lastTickErrorCode()).toBeNull();
    expect(r.localState('a-job').running).toBe(false); // guards released after failures
    expect(r.localState('b-job').running).toBe(false);
    await r.stop();
  });

  it('never reclaims locally while its handler lives, even after the lease expired', async () => {
    const fake = fakeStore(['sla-sweep']);
    fake.store.heartbeat = () => Promise.resolve(false);
    const { definition, runs } = manualJob('sla-sweep');
    const r = runner(fake.store, [definition]);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK);
    await vi.advanceTimersByTimeAsync(10 * T.leaseMs); // lease long expired, row due again
    expect(fake.claims).toEqual(['sla-sweep']);
    expect(runs).toHaveLength(1);
    runs[0]!.finish();
    await r.stop();
  });

  it('reports a handler stuck beyond twice the lease after its deadline, alert-only', async () => {
    const logs = captureLogs();
    const logger = createLogger({ level: 'info', version: 'test', destination: logs.stream });
    const fake = fakeStore(['sla-sweep']);
    fake.store.heartbeat = () => new Promise<boolean>(() => undefined); // hung connection
    const { definition, runs } = manualJob('sla-sweep');
    const r = runner(fake.store, [definition], logger);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK);
    const deadline = 75_000;
    await vi.advanceTimersByTimeAsync(deadline + T.stuckAfterMs - FIRST_TICK);
    expect(r.localState('sla-sweep').stuck).toBe(false);
    await vi.advanceTimersByTimeAsync(T.maxTickMs + FIRST_TICK);
    expect(r.localState('sla-sweep')).toEqual({ running: true, stuck: true });
    expect(logs.lines.filter((l) => l.msg === 'job.handler_stuck')).toHaveLength(1);
    expect(fake.claims).toEqual(['sla-sweep']); // not reclaimed in this process
    runs[0]!.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(r.localState('sla-sweep')).toEqual({ running: false, stuck: false });
    await r.stop();
  });

  it('on shutdown: shouldStop at once, waits for the current unit, records interrupted and releases', async () => {
    const fake = fakeStore(['sla-sweep']);
    const { definition, runs } = manualJob('sla-sweep');
    const r = runner(fake.store, [definition]);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK);
    r.beginStop();
    expect(runs[0]!.options.shouldStop()).toBe(true);
    let stopped = false;
    const stopping = r.stop({ budgetMs: 8_000 }).then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopped).toBe(false); // the current ticket is still running
    runs[0]!.finish();
    await stopping;
    expect(fake.finished[0]).toMatchObject({ outcome: 'interrupted', nextRunDelayMs: 0 });
    expect(fake.rows.get('sla-sweep')!.leaseOwner).toBeNull();
    await vi.advanceTimersByTimeAsync(10 * INTERVAL);
    expect(runs).toHaveLength(1);
  });

  it('logs job.shutdown_abandoned when the budget runs out, leaving the lease to expire', async () => {
    const logs = captureLogs();
    const logger = createLogger({ level: 'info', version: 'test', destination: logs.stream });
    const fake = fakeStore(['sla-sweep']);
    const { definition, runs } = manualJob('sla-sweep');
    const r = runner(fake.store, [definition], logger);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK);
    const stopping = r.stop({ budgetMs: 8_000 });
    await vi.advanceTimersByTimeAsync(8_000);
    await stopping;
    expect(logs.lines.find((l) => l.msg === 'job.shutdown_abandoned')).toMatchObject({
      jobName: 'sla-sweep',
      budgetMs: 8_000,
    });
    expect(fake.rows.get('sla-sweep')!.leaseOwner).toBe(WORKER); // lease left to expire
    runs[0]!.finish();
  });

  it('releases a claim that commits after shutdown began, without running the job', async () => {
    const fake = fakeStore(['sla-sweep']);
    const claim = fake.store.claim.bind(fake.store);
    let releaseClaim!: () => void;
    fake.store.claim = async (input) => {
      await new Promise<void>((resolve) => (releaseClaim = resolve));
      return claim(input);
    };
    const { definition, runs } = manualJob('sla-sweep');
    const r = runner(fake.store, [definition]);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK); // the tick is waiting on its claim
    const stopping = r.stop({ budgetMs: 8_000 });
    releaseClaim();
    await stopping;
    expect(runs).toHaveLength(0);
    expect(fake.finished).toEqual([expect.objectContaining({ outcome: 'interrupted' })]);
    expect(fake.rows.get('sla-sweep')!.leaseOwner).toBeNull();
  });

  it('shutdown during a tick: the tick ends, nothing more is claimed, and no tick follows', async () => {
    const fake = fakeStore(['sla-sweep']);
    const read = fake.store.readSchedules.bind(fake.store);
    let releaseRead!: () => void;
    fake.store.readSchedules = async (names) => {
      await new Promise<void>((resolve) => (releaseRead = resolve));
      return read(names);
    };
    const { definition, runs } = manualJob('sla-sweep');
    const r = runner(fake.store, [definition]);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK);
    const stopping = r.stop({ budgetMs: 8_000 });
    releaseRead();
    await stopping;
    expect(fake.claims).toEqual([]);
    expect(runs).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10 * INTERVAL);
    expect(fake.reads).toHaveLength(1);
  });
});

describe('database context of the durable runner (Phase 3, M2.5)', () => {
  const contextName = () => {
    const c = currentDbContext();
    return c.kind === 'system' ? `system:${c.operation}` : c.kind;
  };

  it('store calls run as jobs; each job body starts with no context and enters its own', async () => {
    const fake = fakeStore(['sla-sweep', 'session-cleanup']);
    const storeCalls: string[] = [];
    // The in-memory store, behind the real per-call wrapper of createJobRepository.
    const recording = Object.fromEntries(
      Object.entries(fake.store).map(([name, method]) => [
        name,
        (...args: unknown[]) => {
          storeCalls.push(`${name} ${contextName()}`);
          return (method as (...a: unknown[]) => unknown)(...args);
        },
      ]),
    ) as JobStore;
    const bodies: string[] = [];
    const job = (
      name: string,
      operation: 'sla-sweep-discovery' | 'session-cleanup',
    ): DurableJobDefinition => ({
      name,
      label: name,
      intervalMs: INTERVAL,
      run: async () => {
        bodies.push(`${name} starts in ${contextName()}`);
        const inside = await runWithDbContext(dbContext.system(operation), async () => {
          await Promise.resolve();
          return contextName();
        });
        bodies.push(`${name} works in ${inside}`);
        bodies.push(`${name} ends in ${contextName()}`);
        return { fields: {}, notable: false };
      },
    });
    const r = runner(asJobsOperation(recording), [
      job('sla-sweep', 'sla-sweep-discovery'),
      job('session-cleanup', 'session-cleanup'),
    ]);
    r.start();
    await vi.advanceTimersByTimeAsync(FIRST_TICK);
    await vi.advanceTimersByTimeAsync(0);
    expect([...bodies].sort()).toEqual([
      'session-cleanup ends in none',
      'session-cleanup starts in none',
      'session-cleanup works in system:session-cleanup',
      'sla-sweep ends in none',
      'sla-sweep starts in none',
      'sla-sweep works in system:sla-sweep-discovery',
    ]);
    const methods = new Set(storeCalls.map((c) => c.split(' ')[0]));
    expect(methods).toEqual(new Set(['readSchedules', 'claim', 'finish']));
    expect(storeCalls.every((c) => c.endsWith(' system:jobs'))).toBe(true);
    expect(fake.finished.map((f) => f.outcome)).toEqual(['succeeded', 'succeeded']);
    await r.stop();
    expect(currentDbContext().kind).toBe('none');
  });
});
