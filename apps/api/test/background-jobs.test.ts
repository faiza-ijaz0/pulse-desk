import { Prisma } from '@pulsedesk/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../src/lib/logger.ts';
import type { PeriodicJob } from '../src/lib/periodic-job.ts';
import {
  createBackgroundJobs,
  type BackgroundJobDefinition,
} from '../src/lib/jobs/background-jobs.ts';
import { JobSchemaError } from '../src/lib/jobs/job-errors.ts';
import { jobTiming, type JobRunner } from '../src/lib/jobs/job-runner.ts';
import type { JobStore } from '../src/lib/jobs/job.repository.ts';
import { captureLogs } from './helpers.ts';

// The scheduler switch: timer by default, durable when asked, and every way durable can fail
// to start, made visible (logs with codes, never messages; the report's mode and reason).

const T = jobTiming(120);

/** A raw-query failure as @prisma/adapter-pg reports it, with this SQLSTATE. */
function sqlError(sqlState: string, message = 'relation "secret_table" does not exist') {
  return new Prisma.PrismaClientKnownRequestError(message, {
    code: 'P2010',
    clientVersion: 'test',
    meta: { driverAdapterError: { cause: { originalCode: sqlState } } },
  });
}
const unavailable = () =>
  new Prisma.PrismaClientKnownRequestError("Can't reach database server", {
    code: 'P1001',
    clientVersion: 'test',
  });

function timerJob() {
  const job = {
    started: 0,
    start: vi.fn(() => {
      job.started++;
    }),
    beginStop: vi.fn(),
    stop: vi.fn((_options?: { budgetMs?: number }) => Promise.resolve()),
  };
  return job satisfies PeriodicJob;
}

function store(overrides: Partial<JobStore> = {}): JobStore {
  return {
    probe: vi.fn(() => Promise.resolve()),
    seed: vi.fn(() => Promise.resolve()),
    readSchedules: vi.fn(() => Promise.resolve({ now: new Date(), schedules: [] })),
    claim: vi.fn(() => Promise.resolve({ kind: 'busy' as const })),
    heartbeat: vi.fn(() => Promise.resolve(true)),
    finish: vi.fn(() => Promise.resolve('recorded' as const)),
    prune: vi.fn(() => Promise.resolve(0)),
    recentRunCounts: vi.fn(() => Promise.resolve([])),
    ...overrides,
  };
}

function fakeRunner() {
  const runner = {
    workerId: 'w',
    started: false,
    start: vi.fn(() => {
      runner.started = true;
    }),
    beginStop: vi.fn(),
    stop: vi.fn(() => Promise.resolve()),
    localState: () => ({ running: false, stuck: false }),
    lastTickErrorCode: () => null,
  };
  return runner satisfies JobRunner;
}

const definitions: BackgroundJobDefinition[] = [
  { name: 'sla-sweep', label: 'SLA', intervalMs: 60_000, run: vi.fn() },
  { name: 'session-cleanup', label: 'Cleanup', intervalMs: null, run: vi.fn() }, // off (0)
  {
    name: 'job-run-retention',
    label: 'Retention',
    intervalMs: 86_400_000,
    durableOnly: true,
    run: vi.fn(),
  },
];

function setup(requestedMode: 'timer' | 'durable', jobStore = store()) {
  const logs = captureLogs();
  const logger = createLogger({ level: 'info', version: 'test', destination: logs.stream });
  const timers = [timerJob()];
  const runner = fakeRunner();
  const createRunner = vi.fn(() => runner);
  const jobs = createBackgroundJobs({
    requestedMode,
    definitions,
    timerJobs: timers,
    store: jobStore,
    timing: T,
    logger,
    monotonicNow: () => Date.now(),
    createRunner,
  });
  return { jobs, logs, timers, runner, createRunner, jobStore };
}

beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-09T12:00:00Z') }));
afterEach(() => vi.useRealTimers());

describe('timer mode (default)', () => {
  it('starts the timers and never touches the job tables', async () => {
    const probe = vi.fn(() => Promise.resolve());
    const readSchedules = vi.fn(() => Promise.resolve({ now: new Date(), schedules: [] }));
    const { jobs, timers, createRunner } = setup('timer', store({ probe, readSchedules }));
    jobs.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(timers[0]!.started).toBe(1);
    expect(probe).not.toHaveBeenCalled();
    expect(createRunner).not.toHaveBeenCalled();
    expect(jobs.state()).toMatchObject({
      requestedMode: 'timer',
      activeMode: 'timer',
      reason: null,
    });
    const report = await jobs.report();
    expect(readSchedules).not.toHaveBeenCalled();
    expect(report.stateAvailable).toBe(false);
    expect(report.jobs.map((j) => [j.name, j.enabled])).toEqual([
      ['sla-sweep', true],
      ['session-cleanup', false],
      ['job-run-retention', false], // durable-only
    ]);
  });
});

describe('durable mode', () => {
  it('probes, seeds only enabled jobs, and starts the runner; no timers', async () => {
    const seed = vi.fn((_jobs: readonly { name: string; firstRunDelayMs: number }[]) =>
      Promise.resolve(),
    );
    const { jobs, timers, runner, logs } = setup('durable', store({ seed }));
    jobs.start();
    expect(jobs.state().activeMode).toBe('durable-initializing');
    await vi.advanceTimersByTimeAsync(0);
    expect(jobs.state()).toMatchObject({ activeMode: 'durable', reason: null });
    expect(seed).toHaveBeenCalledWith([
      { name: 'sla-sweep', firstRunDelayMs: 30_000 },
      { name: 'job-run-retention', firstRunDelayMs: 30_000 },
    ]);
    expect(runner.started).toBe(true);
    expect(timers[0]!.started).toBe(0);
    expect(logs.lines.find((l) => l.msg === 'job.scheduler_started')).toMatchObject({
      activeMode: 'durable',
    });
  });

  it.each([
    ['missing tables (probe)', new JobSchemaError('TABLES_MISSING'), 'TABLES_MISSING', undefined],
    ['missing tables (42P01)', sqlError('42P01'), 'TABLES_MISSING', '42P01'],
    [
      'a missing constraint (probe)',
      new JobSchemaError('SCHEMA_MISMATCH'),
      'SCHEMA_MISMATCH',
      undefined,
    ],
    ['a missing column (42703)', sqlError('42703'), 'SCHEMA_MISMATCH', '42703'],
    ['a type mismatch (42804)', sqlError('42804'), 'SCHEMA_MISMATCH', '42804'],
    ['permission denied (42501)', sqlError('42501'), 'PERMISSION_DENIED', '42501'],
    ['anything else', new Error('relation "secret_table" exploded'), 'INIT_FAILED', 'UNHANDLED'],
  ])('falls back to timers, visibly, on %s', async (_label, error, reason, errorCode) => {
    const { jobs, timers, runner, logs } = setup(
      'durable',
      store({ probe: () => Promise.reject(error) }),
    );
    jobs.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(jobs.state()).toMatchObject({
      requestedMode: 'durable',
      activeMode: 'durable-fallback',
      reason,
    });
    expect(timers[0]!.started).toBe(1);
    expect(runner.started).toBe(false);
    const fallback = logs.lines.filter((l) => l.msg === 'job.scheduler_fallback');
    expect(fallback).toEqual([
      expect.objectContaining({ level: 'error', reason, activeMode: 'durable-fallback' }),
    ]);
    expect(fallback[0]!.errorCode).toBe(errorCode);
    expect(logs.text()).not.toContain('secret_table'); // never the database's message

    // Reminded at most hourly while it lasts.
    await vi.advanceTimersByTimeAsync(60 * 60_000 - 1);
    expect(logs.lines.filter((l) => l.msg === 'job.scheduler_fallback')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(logs.lines.filter((l) => l.msg === 'job.scheduler_fallback')).toHaveLength(2);
    const report = await jobs.report();
    expect(report).toMatchObject({ activeMode: 'durable-fallback', reason, stateAvailable: false });
    await jobs.stop();
  });

  it('stays initializing while the database is down: retries 5 s doubling to 60 s, escalates after 10 min, runs nothing', async () => {
    let down = true;
    const probe = vi.fn(() => (down ? Promise.reject(unavailable()) : Promise.resolve()));
    const { jobs, timers, runner, logs } = setup('durable', store({ probe }));
    await vi.advanceTimersByTimeAsync(1_000); // `since` must move off construction time
    jobs.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(jobs.state()).toMatchObject({
      activeMode: 'durable-initializing',
      reason: 'DATABASE_UNAVAILABLE',
    });
    const unavailableSince = jobs.state().since;
    expect(unavailableSince).toBe('2026-12-09T12:00:01.000Z');
    const delays: number[] = [];
    for (const delay of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      const before = probe.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1);
      if (probe.mock.calls.length === before + 1) delays.push(delay);
    }
    expect(delays).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
    expect(jobs.state().since).toBe(unavailableSince); // retries don't move it
    expect(timers[0]!.started).toBe(0); // no fallback for a transient outage
    expect(runner.started).toBe(false);
    expect(
      logs.lines.filter((l) => l.msg === 'job.scheduler_initializing' && l.level === 'error'),
    ).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const errors = () =>
      logs.lines.filter((l) => l.msg === 'job.scheduler_initializing' && l.level === 'error');
    expect(errors()).toHaveLength(1);
    expect(errors()[0]).toMatchObject({ errorCode: 'P1001', reason: 'DATABASE_UNAVAILABLE' });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(errors()).toHaveLength(1); // at most every 10 minutes

    down = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(jobs.state()).toMatchObject({ activeMode: 'durable', reason: null });
    expect(runner.started).toBe(true);
    expect(timers[0]!.started).toBe(0);
  });

  it('after a successful start, read failures are reported as durable state errors, never a switch', async () => {
    const jobStore = store();
    const { jobs, timers } = setup('durable', jobStore);
    jobs.start();
    await vi.advanceTimersByTimeAsync(0);
    jobStore.readSchedules = () => Promise.reject(unavailable());
    const report = await jobs.report();
    expect(report).toMatchObject({
      activeMode: 'durable',
      stateAvailable: false,
      stateErrorCode: 'P1001',
    });
    expect(timers[0]!.started).toBe(0);
  });

  it('a shutdown during initialization stops retries, and a late probe starts nothing', async () => {
    let finishProbe!: () => void;
    const { jobs, timers, runner } = setup(
      'durable',
      store({ probe: () => new Promise<void>((resolve) => (finishProbe = resolve)) }),
    );
    jobs.start();
    await vi.advanceTimersByTimeAsync(0);
    jobs.beginStop();
    finishProbe();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(runner.started).toBe(false);
    expect(timers[0]!.started).toBe(0);
  });

  it('stop passes the budget to the runner and the timers', async () => {
    const { jobs, runner, timers } = setup('durable');
    jobs.start();
    await vi.advanceTimersByTimeAsync(0);
    await jobs.stop({ budgetMs: 8_000 });
    expect(runner.beginStop).toHaveBeenCalled();
    expect(runner.stop).toHaveBeenCalledWith({ budgetMs: 8_000 });
    expect(timers[0]!.stop).toHaveBeenCalledWith({ budgetMs: 8_000 });
  });
});

describe('report (durable)', () => {
  it('shows lease, overdue and 24 h counts, with no run, worker or user IDs', async () => {
    const now = new Date('2026-12-09T12:00:00Z');
    const at = (s: number) => new Date(now.getTime() + s * 1000);
    const row = (name: string, overrides: Record<string, unknown>) => ({
      name,
      nextRunAt: at(-10),
      fence: 4,
      leaseOwner: '00000000-0000-4000-8000-0000000000aa',
      leaseExpiresAt: at(60),
      currentRunId: '00000000-0000-4000-8000-0000000000bb',
      lastStartedAt: at(-5),
      lastFinishedAt: at(-70),
      lastSucceededAt: at(-70),
      lastFailedAt: null,
      lastStatus: 'succeeded',
      lastErrorCode: null,
      consecutiveFailures: 0,
      ...overrides,
    });
    const jobStore = store({
      readSchedules: () =>
        Promise.resolve({
          now,
          schedules: [
            row('sla-sweep', {}),
            row('job-run-retention', {
              nextRunAt: at(-3 * 86_400),
              leaseOwner: null,
              leaseExpiresAt: null,
              currentRunId: null,
              lastStatus: 'failed',
              lastErrorCode: 'P1001',
              consecutiveFailures: 3,
            }),
          ],
        }),
      recentRunCounts: () =>
        Promise.resolve([
          { jobName: 'sla-sweep', status: 'succeeded', count: 1400 },
          { jobName: 'sla-sweep', status: 'failed', count: 2 },
        ]),
    });
    const { jobs } = setup('durable', jobStore);
    jobs.start();
    await vi.advanceTimersByTimeAsync(0);
    const report = await jobs.report();
    expect(report.stateAvailable).toBe(true);
    const [sla, cleanup, retention] = report.jobs;
    expect(sla).toMatchObject({
      enabled: true,
      leaseHeld: true,
      overdue: false,
      runsLast24h: { succeeded: 1400, failed: 2 },
      lastStatus: 'succeeded',
    });
    expect(cleanup).toMatchObject({ enabled: false, nextRunAt: null });
    expect(retention).toMatchObject({
      enabled: true,
      leaseHeld: false,
      overdue: true,
      consecutiveFailures: 3,
      lastErrorCode: 'P1001',
    });
    const json = JSON.stringify(report);
    expect(json).not.toMatch(/0000000000aa|0000000000bb|leaseOwner|currentRunId|fence/);
  });
});
