import { createServer } from 'node:http';
import { createPrismaClient, dbContext, runWithDbContext } from '@pulsedesk/db';
import { createApiRouter } from './api-router.ts';
import { createApp } from './app.ts';
import { parseEnv } from './config/env.ts';
import { createLogger } from './lib/logger.ts';
import { systemClock } from './lib/clock.ts';
import { createDatabaseTimeSource } from './lib/db-time.ts';
import { createBackgroundJobs } from './lib/jobs/background-jobs.ts';
import {
  createJobRunRetention,
  JOB_RUN_RETENTION_INTERVAL_SECONDS,
} from './lib/jobs/job-run-retention.ts';
import { jobTiming } from './lib/jobs/job-runner.ts';
import { createJobRepository } from './lib/jobs/job.repository.ts';
import { jobIntervalMs } from './lib/periodic-job.ts';
import { createShutdown, jobStopBudgetMs, registerProcessHandlers } from './lib/lifecycle.ts';
import { loadEnvFile } from './lib/load-env-file.ts';
import { databaseIsolationOptions } from './lib/database-isolation.ts';
import { createAutoCloseRepository } from './modules/auto-close/auto-close.repository.ts';
import {
  autoCloseIntervalMs,
  createAutoCloseScheduler,
  summarizeAutoClose,
} from './modules/auto-close/auto-close.scheduler.ts';
import { createAutoCloseService } from './modules/auto-close/auto-close.service.ts';
import { createSlaPauseGateRepository } from './modules/sla/sla-pause-gate.repository.ts';
import { createSlaPauseGateService } from './modules/sla/sla-pause-gate.service.ts';
import { createSlaSweepRepository } from './modules/sla/sla-sweep.repository.ts';
import { createSessionCleanupRepository } from './modules/session-cleanup/session-cleanup.repository.ts';
import {
  createSessionCleanupScheduler,
  sessionCleanupIntervalMs,
  summarizeSessionCleanup,
} from './modules/session-cleanup/session-cleanup.scheduler.ts';
import { createSessionCleanupService } from './modules/session-cleanup/session-cleanup.service.ts';
import {
  createSlaSweepScheduler,
  slaSweepIntervalMs,
  summarizeSlaSweep,
} from './modules/sla/sla-sweep.scheduler.ts';
import { createSlaSweepService } from './modules/sla/sla-sweep.service.ts';
import { databaseReadinessCheck } from './modules/health/health.service.ts';

async function main(): Promise<void> {
  loadEnvFile();

  const result = parseEnv(process.env);
  if (!result.ok) {
    // The logger is configured from env, so report invalid configuration directly.
    process.stderr.write(
      `\nPulseDesk API refused to start: invalid configuration\n${result.problems.map((p) => `  - ${p}`).join('\n')}\n\n` +
        'See .env.example and docs/development.md for every variable.\n\n',
    );
    process.exitCode = 1;
    return;
  }
  const env = result.env;

  const prettyStream =
    env.NODE_ENV === 'development' && process.stdout.isTTY
      ? (await import('pino-pretty')).default({ colorize: true, translateTime: 'SYS:HH:MM:ss.l' })
      : undefined;
  const logger = createLogger({
    level: env.LOG_LEVEL,
    version: env.APP_VERSION,
    ...(prettyStream && { destination: prettyStream }),
  });

  // Prisma connects lazily, so a database outage doesn't stop the process from starting
  // (GET /health stays liveness-only); requests that need the database fail with a 503.
  // Database isolation (Phase 3, M2): inert unless DB_TENANT_CONTEXT, DB_CONTEXT_VIOLATIONS or
  // DB_TENANT_GUARD is set; violations are logged by name only.
  const db = createPrismaClient({
    connectionString: env.DATABASE_URL,
    ...databaseIsolationOptions(env, logger),
  });
  // One Clock for everything in this process: ticket status writes (through the router) and
  // the SLA pause gate's activation read this same instance (M9).
  const clock = systemClock;
  // The SLA and auto-close sweeps judge deadlines against PostgreSQL's time, not this
  // instance's clock, so instances never disagree about "now"
  // (docs/architecture/background-jobs.md).
  const databaseTime = createDatabaseTimeSource(db);

  // The background jobs' work: the same services in timer and durable mode.
  const slaSweepService = createSlaSweepService({
    repository: createSlaSweepRepository(db),
    clock,
    timeSource: databaseTime,
    logger,
    batchSize: env.SLA_SWEEP_BATCH_SIZE,
  });
  const autoCloseService = createAutoCloseService({
    repository: createAutoCloseRepository(db),
    clock,
    timeSource: databaseTime,
    logger,
    batchSize: env.AUTO_CLOSE_BATCH_SIZE,
  });
  const sessionCleanupService = createSessionCleanupService({
    repository: createSessionCleanupRepository(db),
    clock,
    retentionDays: env.SESSION_RETENTION_DAYS,
    idleTimeoutMinutes: env.SESSION_IDLE_TIMEOUT_MINUTES,
    batchSize: env.SESSION_CLEANUP_BATCH_SIZE,
  });
  const jobStore = createJobRepository(db);

  // How often each job runs; null = off (interval 0, or always under NODE_ENV=test). The same
  // settings apply in both scheduler modes, so SESSION_CLEANUP_INTERVAL_SECONDS=0 keeps the
  // session cleanup off whichever scheduler runs.
  const sweepIntervalMs = slaSweepIntervalMs(env);
  const autoCloseMs = autoCloseIntervalMs(env);
  const sessionCleanupMs = sessionCleanupIntervalMs(env);

  // Timer mode (JOB_SCHEDULER=timer, the default, and the durable fallback): in this process,
  // on timers (lib/periodic-job.ts), exactly as before Phase 2.
  const timerJobs = [
    sweepIntervalMs === null
      ? undefined
      : createSlaSweepScheduler({
          intervalMs: sweepIntervalMs,
          logger,
          sweep: (options) => slaSweepService.sweep(options),
        }),
    autoCloseMs === null
      ? undefined
      : createAutoCloseScheduler({
          intervalMs: autoCloseMs,
          logger,
          sweep: (options) => autoCloseService.sweep(options),
        }),
    sessionCleanupMs === null
      ? undefined
      : createSessionCleanupScheduler({
          intervalMs: sessionCleanupMs,
          logger,
          cleanup: (options) => sessionCleanupService.cleanup(options),
        }),
  ].filter((job) => job !== undefined);

  // Durable mode (JOB_SCHEDULER=durable): the same work under PostgreSQL leases
  // (lib/jobs/), plus the runner's own history retention.
  const jobRunRetention = createJobRunRetention({
    store: jobStore,
    retentionDays: env.JOB_RUN_RETENTION_DAYS,
  });
  const jobs = createBackgroundJobs({
    requestedMode: env.JOB_SCHEDULER,
    timerJobs,
    store: jobStore,
    timing: jobTiming(env.JOB_LEASE_SECONDS),
    logger,
    definitions: [
      {
        name: 'sla-sweep',
        label: 'SLA sweep',
        intervalMs: sweepIntervalMs,
        run: async (options) => summarizeSlaSweep(await slaSweepService.sweep(options)),
      },
      {
        name: 'auto-close',
        label: 'Auto-close sweep',
        intervalMs: autoCloseMs,
        run: async (options) => summarizeAutoClose(await autoCloseService.sweep(options)),
      },
      {
        name: 'session-cleanup',
        label: 'Session cleanup',
        intervalMs: sessionCleanupMs,
        run: async (options) =>
          summarizeSessionCleanup(await sessionCleanupService.cleanup(options)),
      },
      {
        name: 'job-run-retention',
        label: 'Job run retention',
        intervalMs: jobIntervalMs(env.NODE_ENV, JOB_RUN_RETENTION_INTERVAL_SECONDS),
        durableOnly: true,
        run: (options) => jobRunRetention.run(options),
      },
    ],
  });

  const apiRouter = createApiRouter({
    env,
    db,
    logger,
    clock,
    // Explicit system operations (M2.4): the job tables and the readiness probe.
    jobsStatus: () => runWithDbContext(dbContext.system('jobs'), () => jobs.report()),
  });
  const server = createServer(
    createApp({
      env,
      logger,
      clock,
      apiRouter,
      checkDatabase: databaseReadinessCheck(db),
    }),
  );
  server.keepAliveTimeout = 65_000; // longer than typical load-balancer idle timeouts
  server.headersTimeout = 66_000;

  // The SLA pause gate's startup action (SLA_PAUSE_GATE_ACTION), before the server listens or
  // the sweeps start. It is awaited to the end, never raced against a timer here: when it
  // returns, its transaction has committed or rolled back, so no change can land later. The
  // database and Prisma bound how long it can take (sla-pause-gate.repository.ts). A failure is
  // logged with its read-back commit status and never stops the process; ticket writes read the
  // gate under their own row lock, so they follow whatever state is actually committed.
  const slaPauseGate = createSlaPauseGateService({
    repository: createSlaPauseGateRepository(db),
    clock,
    logger,
  });
  await slaPauseGate.runStartupAction(env.SLA_PAUSE_GATE_ACTION);

  const shutdown = createShutdown({
    server,
    logger,
    timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
    // Before the HTTP drain: no tick, claim, batch or ticket starts from here on.
    onShutdownStart: () => jobs.beginStop(),
    // In parallel with the drain: a running job finishes its current ticket, then records
    // `interrupted` and releases its lease, within budget; past it, the lease just expires.
    stopBackground: () => jobs.stop({ budgetMs: jobStopBudgetMs(env.SHUTDOWN_TIMEOUT_MS) }),
    onClose: () => db.$disconnect(),
  });
  registerProcessHandlers(shutdown, logger);

  server.on('error', (error) => {
    logger.fatal({ err: error }, 'HTTP server failed to start');
    process.exitCode = 1;
  });
  server.listen(env.API_PORT, env.API_HOST, () => {
    logger.info(
      { host: env.API_HOST, port: env.API_PORT, env: env.NODE_ENV },
      'PulseDesk API listening',
    );
    // Read-only and not awaited: a slow or unreachable database never delays serving.
    slaPauseGate.checkInvariants().catch((error: unknown) => {
      logger.warn({ err: error }, 'SLA pause gate invariant check could not run');
    });
    // Only once the server is up, so a failed start never leaves a sweep running.
    jobs.start();
    if (sweepIntervalMs !== null) {
      logger.info(
        { intervalSeconds: env.SLA_SWEEP_INTERVAL_SECONDS },
        'SLA breach sweep scheduled',
      );
    } else {
      logger.info({ nodeEnv: env.NODE_ENV }, 'SLA breach sweep disabled');
    }
    if (autoCloseMs !== null) {
      logger.info(
        { intervalSeconds: env.AUTO_CLOSE_SWEEP_INTERVAL_SECONDS },
        'Auto-close sweep scheduled',
      );
    } else {
      logger.info({ nodeEnv: env.NODE_ENV }, 'Auto-close sweep disabled');
    }
    if (sessionCleanupMs !== null) {
      logger.info(
        {
          intervalSeconds: env.SESSION_CLEANUP_INTERVAL_SECONDS,
          retentionDays: env.SESSION_RETENTION_DAYS,
        },
        'Session cleanup scheduled',
      );
    } else {
      logger.info({ nodeEnv: env.NODE_ENV }, 'Session cleanup disabled');
    }
  });
}

void main();
