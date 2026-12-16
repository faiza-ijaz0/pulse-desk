import { z } from 'zod';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

const originList = z
  .string()
  .trim()
  .min(1, 'must list at least one origin')
  .transform((value, ctx) => {
    const origins: string[] = [];
    for (const raw of value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)) {
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        ctx.addIssue({ code: 'custom', message: `"${raw}" is not a valid URL` });
        return z.NEVER;
      }
      if (url.origin !== raw.replace(/\/$/, '')) {
        ctx.addIssue({
          code: 'custom',
          message: `"${raw}" must be a bare origin (scheme://host[:port])`,
        });
        return z.NEVER;
      }
      origins.push(url.origin);
    }
    return origins;
  });

const port = z.coerce.number().int().min(1).max(65_535);
const positiveInt = z.coerce.number().int().positive();
const booleanString = z
  .enum(['true', 'false'], { error: 'must be "true" or "false"' })
  .transform((value) => value === 'true');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ALLOWLISTED_USERS = 5;

/**
 * Comma-separated user IDs, trimmed, lower-cased and deduplicated; at most 5. Problems give an
 * entry's position, never its value. Unset (or empty, see parseEnv) yields an empty list.
 */
const userIdList = z.string().transform((value, ctx) => {
  const ids = new Set<string>();
  const entries = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const [index, entry] of entries.entries()) {
    if (!UUID.test(entry)) {
      ctx.addIssue({ code: 'custom', message: `entry ${index + 1} is not a UUID` });
      return z.NEVER;
    }
    ids.add(entry.toLowerCase());
  }
  if (ids.size > MAX_ALLOWLISTED_USERS) {
    ctx.addIssue({
      code: 'custom',
      message: `must list at most ${MAX_ALLOWLISTED_USERS} distinct user IDs`,
    });
    return z.NEVER;
  }
  return [...ids];
});

/** The value shipped in .env.example. Accepted only in development. */
export const PLACEHOLDER_SESSION_SECRET = 'replace-me-with-a-random-32-plus-character-value';

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
    APP_VERSION: z.string().trim().min(1).default('0.0.0-dev'),

    API_HOST: z.string().trim().min(1).default('127.0.0.1'),
    API_PORT: port.default(4000),
    WEB_ORIGIN: originList,
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),

    DATABASE_URL: z
      .string()
      .trim()
      .regex(/^postgres(ql)?:\/\//, 'must be a postgresql:// connection URL'),

    SESSION_SECRET: z.string().min(32, 'must be at least 32 characters'),
    // RFC 6265 cookie-name token characters only.
    SESSION_COOKIE_NAME: z
      .string()
      .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, 'must be a valid cookie name')
      .default('pd_sid'),
    SESSION_COOKIE_SECURE: booleanString.default(false),
    SESSION_IDLE_TIMEOUT_MINUTES: positiveInt.max(60 * 24 * 30).default(720),
    SESSION_ABSOLUTE_TIMEOUT_DAYS: positiveInt.max(90).default(14),

    // Shared with the reverse proxy (Vercel), which sends it on every request it forwards.
    // When set, everything except GET /health requires it. Required in production.
    // The character set also rejects an unexpanded `$PROXY_SHARED_SECRET` placeholder.
    PROXY_SHARED_SECRET: z
      .string()
      .min(32, 'must be at least 32 characters')
      .regex(/^[A-Za-z0-9_-]+$/, 'must contain only letters, digits, "-" and "_" (e.g. base64url)')
      .optional(),

    // TEMPORARY (with GET /api/v1/account/proxy-chain): the user IDs allowed to call the
    // proxy-chain diagnostic. Unset or empty disables it; everyone else gets the usual 404.
    PROXY_DIAGNOSTIC_USER_IDS: userIdList.default([]),

    // The user IDs allowed to read the operator-only job status (GET /api/v1/ops/jobs).
    // Independent of PROXY_DIAGNOSTIC_USER_IDS. Unset or empty: everyone gets the usual 404.
    OPS_USER_IDS: userIdList.default([]),

    RATE_LIMIT_GLOBAL_PER_MINUTE: positiveInt.default(300),
    RATE_LIMIT_AUTH_PER_15_MINUTES: positiveInt.default(10),
    // Account self-service writes (profile, session revocation): every attempt, counted per
    // signed-in user and per client IP.
    RATE_LIMIT_ACCOUNT_PER_15_MINUTES: positiveInt.default(30),
    SHUTDOWN_TIMEOUT_MS: positiveInt.default(10_000),

    // SLA breach sweep (modules/sla). It runs inside this API process, which assumes a single
    // instance (docs/deployment.md). 0 turns it off; it never runs when NODE_ENV=test.
    SLA_SWEEP_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(3600).default(60),
    // Tickets per batch; a sweep reads at most a bounded number of batches per target.
    SLA_SWEEP_BATCH_SIZE: positiveInt.max(1000).default(100),

    // Auto-close sweep (modules/auto-close), also in-process (single instance). 0 turns it
    // off; it never runs when NODE_ENV=test. Each organization sets its own delay.
    AUTO_CLOSE_SWEEP_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(3600).default(300),
    AUTO_CLOSE_BATCH_SIZE: positiveInt.max(1000).default(100),

    // Session cleanup (modules/session-cleanup), also in-process. Deletes sessions that have
    // been over (revoked, expired or idle-expired) for longer than SESSION_RETENTION_DAYS;
    // active sessions are never touched. 0 turns it off; it never runs when NODE_ENV=test.
    SESSION_CLEANUP_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(86_400).default(3600),
    SESSION_CLEANUP_BATCH_SIZE: positiveInt.max(5000).default(500),
    SESSION_RETENTION_DAYS: positiveInt.max(365).default(30),

    // Background job scheduler (docs/architecture/background-jobs.md). `timer` (default): the
    // in-process timers above. `durable`: PostgreSQL leases (JobSchedule / JobRun tables, which
    // the 20261209000000_durable_jobs migration creates); it falls back to timers, visibly, when
    // those tables are missing or don't match. Intervals and "0 = off" apply in both modes.
    JOB_SCHEDULER: z.enum(['timer', 'durable']).default('timer'),
    // Durable mode: a run's lease. Heartbeat every lease/8; a run stops itself
    // max(45 s, 3/8 lease) before its lease could expire.
    JOB_LEASE_SECONDS: z.coerce.number().int().min(90).max(600).default(120),
    // Durable mode: finished JobRun rows older than this are pruned daily (running ones never).
    JOB_RUN_RETENTION_DAYS: positiveInt.max(365).default(14),

    // The SLA pause gate (M9; docs/architecture/data-model.md, "SLA pause gate"): an action run
    // once at startup, before the server listens. `none` (default) changes nothing; `activate`
    // and `deactivate` are idempotent, so leaving one set across restarts is safe. Activate only
    // once every running API instance is gate-aware (docs/deployment.md).
    SLA_PAUSE_GATE_ACTION: z.enum(['none', 'activate', 'deactivate']).default('none'),

    // Database isolation (Phase 3, M2; docs/architecture/data-model.md, "Database context").
    // All unset (the default): the client is inert and the tenant guard keeps its default.
    DB_TENANT_CONTEXT: z.enum(['on', 'off']).optional(),
    DB_CONTEXT_VIOLATIONS: z.enum(['enforce', 'log']).optional(),
    DB_TENANT_GUARD: z.enum(['enforce', 'log', 'off']).optional(),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV !== 'development' && env.SESSION_SECRET === PLACEHOLDER_SESSION_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['SESSION_SECRET'],
        message: 'must be replaced with a random value outside development',
      });
    }
    // Browsers silently drop __Host-/__Secure- cookies that lack the Secure flag.
    if (/^__(Host|Secure)-/.test(env.SESSION_COOKIE_NAME) && !env.SESSION_COOKIE_SECURE) {
      ctx.addIssue({
        code: 'custom',
        path: ['SESSION_COOKIE_SECURE'],
        message: 'must be true when SESSION_COOKIE_NAME uses the __Host- or __Secure- prefix',
      });
    }
    // M2 rollout (decision D4): production may only observe. Requests don't establish a
    // database context yet (M2.4), so applying or enforcing one would break them.
    if (env.NODE_ENV === 'production' && env.DB_TENANT_CONTEXT === 'on') {
      ctx.addIssue({
        code: 'custom',
        path: ['DB_TENANT_CONTEXT'],
        message: 'must not be on in production during Phase 3 M2 (use off)',
      });
    }
    if (env.NODE_ENV === 'production' && env.DB_CONTEXT_VIOLATIONS === 'enforce') {
      ctx.addIssue({
        code: 'custom',
        path: ['DB_CONTEXT_VIOLATIONS'],
        message: 'must not be enforce in production during Phase 3 M2 (use log)',
      });
    }
    if (env.PROXY_SHARED_SECRET !== undefined && env.PROXY_SHARED_SECRET === env.SESSION_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['PROXY_SHARED_SECRET'],
        message: 'must be independent of SESSION_SECRET',
      });
    }
    if (env.NODE_ENV === 'production') {
      // Fail closed: without it, anyone who finds the API host could bypass the proxy.
      if (env.PROXY_SHARED_SECRET === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['PROXY_SHARED_SECRET'],
          message: 'is required in production',
        });
      }
      if (!env.SESSION_COOKIE_SECURE) {
        ctx.addIssue({
          code: 'custom',
          path: ['SESSION_COOKIE_SECURE'],
          message: 'must be true in production',
        });
      }
      // __Host- pins the cookie to this exact host, over HTTPS, for every path.
      if (!env.SESSION_COOKIE_NAME.startsWith('__Host-')) {
        ctx.addIssue({
          code: 'custom',
          path: ['SESSION_COOKIE_NAME'],
          message: 'must use the __Host- prefix in production (e.g. __Host-pd_sid)',
        });
      }
      for (const origin of env.WEB_ORIGIN) {
        if (!origin.startsWith('https://')) {
          ctx.addIssue({
            code: 'custom',
            path: ['WEB_ORIGIN'],
            message: `must use https in production (got ${origin})`,
          });
        }
      }
    }
  });

export type Env = z.infer<typeof envSchema>;

export type EnvResult = { ok: true; env: Env } | { ok: false; problems: string[] };

/**
 * Validates configuration. Problems name the variable and the rule that failed but never
 * echo the supplied value, so secrets cannot leak into startup logs.
 */
export function parseEnv(source: Record<string, string | undefined>): EnvResult {
  // Treat empty strings as unset so `FOO=` in .env falls back to the default.
  const cleaned = Object.fromEntries(
    Object.entries(source).filter(([, v]) => v !== undefined && v !== ''),
  );
  const result = envSchema.safeParse(cleaned);
  if (result.success) return { ok: true, env: result.data };

  const problems = result.error.issues.map((issue) => {
    const key = issue.path.join('.') || '(root)';
    // Zod 4 omits `issue.input` unless `reportInput` is on (which would risk echoing
    // secrets), so decide "missing" from the source rather than from the issue.
    const missing = issue.path.length === 1 && !(String(issue.path[0]) in cleaned);
    return `${key} ${missing ? 'is required' : issue.message}`;
  });
  return { ok: false, problems };
}
