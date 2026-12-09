import { randomUUID } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../src/config/env.ts';
import { setAuth } from '../src/http/auth-context.ts';
import type { JobsStatusReport } from '../src/lib/jobs/background-jobs.ts';
import { opsRoutes } from '../src/modules/ops/ops.routes.ts';
import { TEST_ENV_DEFAULTS, WEB_ORIGIN, buildTestApp, testEnv } from './helpers.ts';

// GET /api/v1/ops/jobs: OPS_USER_IDS only, the standard 404 for everyone else, no-store,
// aggregate fields only. Random IDs per run: no real user ID appears in the tests.

const OPERATOR_ID = randomUUID();
const DIAGNOSTIC_ID = randomUUID();
const OTHER_ID = randomUUID();
type Caller = 'operator' | 'diagnostic' | 'other' | 'signed-out';

const REPORT: JobsStatusReport = {
  requestedMode: 'durable',
  activeMode: 'durable-fallback',
  reason: 'SCHEMA_MISMATCH',
  since: '2026-12-09T12:00:00.000Z',
  stateAvailable: false,
  stateErrorCode: null,
  tickErrorCode: null,
  jobs: [
    {
      name: 'sla-sweep',
      enabled: true,
      intervalSeconds: 60,
      running: false,
      stuck: false,
      nextRunAt: null,
      overdue: null,
      leaseHeld: null,
      lastStatus: null,
      lastStartedAt: null,
      lastFinishedAt: null,
      lastSucceededAt: null,
      lastFailedAt: null,
      lastErrorCode: null,
      consecutiveFailures: null,
      runsLast24h: null,
    },
  ],
};

function setup(env: Record<string, string> = {}) {
  const merged = { OPS_USER_IDS: OPERATOR_ID, PROXY_DIAGNOSTIC_USER_IDS: DIAGNOSTIC_ID, ...env };
  const jobsStatus = vi.fn(() => Promise.resolve(REPORT));
  const fakeAuthenticate: RequestHandler = (req, _res, next) => {
    const caller = (req.get('x-test-caller') ?? 'operator') as Caller;
    if (caller !== 'signed-out') {
      const id = { operator: OPERATOR_ID, diagnostic: DIAGNOSTIC_ID, other: OTHER_ID }[caller];
      setAuth(req, {
        sessionId: randomUUID(),
        user: { id, email: 'ops@example.test', name: 'Ops' },
        activeOrganizationId: null,
        expiresAt: new Date(Date.now() + 3600_000),
      });
    }
    next();
  };
  const apiRouter = Router();
  apiRouter.use(fakeAuthenticate);
  apiRouter.use(opsRoutes({ allowedUserIds: testEnv(merged).OPS_USER_IDS, jobsStatus }));
  const { app } = buildTestApp({ env: merged, apiRouter });
  const get = (path: string, caller: Caller) =>
    request(app).get(`/api/v1${path}`).set('Origin', WEB_ORIGIN).set('x-test-caller', caller);
  return { get, jobsStatus };
}

async function expectStandardNotFound(
  res: request.Response,
  get: (path: string, caller: Caller) => request.Test,
  caller: Caller,
) {
  const unknown = await get('/ops/no-such-route', caller);
  expect(res.status).toBe(404);
  const normalize = (r: request.Response) =>
    JSON.stringify(r.body)
      .replaceAll(/"requestId":"[^"]*"/g, '')
      .replaceAll('/ops/jobs', '/X')
      .replaceAll('/ops/no-such-route', '/X');
  expect(normalize(res)).toBe(normalize(unknown));
  expect(res.headers['cache-control']).toBe(unknown.headers['cache-control']);
}

describe('GET /ops/jobs', () => {
  it('returns the aggregate report to a listed operator, never cached', async () => {
    const { get, jobsStatus } = setup();
    const res = await get('/ops/jobs', 'operator');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual(REPORT);
    expect(jobsStatus).toHaveBeenCalledOnce();
  });

  it.each(['other', 'signed-out', 'diagnostic'] as const)(
    'answers the standard 404 to %s, without building the report',
    async (caller) => {
      const { get, jobsStatus } = setup();
      await expectStandardNotFound(await get('/ops/jobs', caller), get, caller);
      expect(jobsStatus).not.toHaveBeenCalled();
    },
  );

  it('is off for everyone while OPS_USER_IDS is empty', async () => {
    const { get, jobsStatus } = setup({ OPS_USER_IDS: '' });
    await expectStandardNotFound(await get('/ops/jobs', 'operator'), get, 'operator');
    expect(jobsStatus).not.toHaveBeenCalled();
  });

  it('keeps the two allowlists independent: an operator gets no diagnostic access', () => {
    const parsed = testEnv({ OPS_USER_IDS: OPERATOR_ID, PROXY_DIAGNOSTIC_USER_IDS: DIAGNOSTIC_ID });
    expect(parsed.OPS_USER_IDS).toEqual([OPERATOR_ID]);
    expect(parsed.PROXY_DIAGNOSTIC_USER_IDS).toEqual([DIAGNOSTIC_ID]);
    expect(testEnv({ OPS_USER_IDS: OPERATOR_ID }).PROXY_DIAGNOSTIC_USER_IDS).toEqual([]);
  });

  it('matches IDs case-insensitively', async () => {
    const { get } = setup({ OPS_USER_IDS: OPERATOR_ID.toUpperCase() });
    expect((await get('/ops/jobs', 'operator')).status).toBe(200);
  });
});

describe('Phase 2 job settings', () => {
  const parse = (values: Record<string, string>) => {
    const result = parseEnv({ ...TEST_ENV_DEFAULTS, ...values });
    return result.ok ? result.env : result.problems;
  };

  it('defaults to the timer scheduler, a 120 s lease and 14 days of run history', () => {
    expect(parse({})).toMatchObject({
      JOB_SCHEDULER: 'timer',
      JOB_LEASE_SECONDS: 120,
      JOB_RUN_RETENTION_DAYS: 14,
      OPS_USER_IDS: [],
    });
  });

  it('accepts durable, and refuses unknown modes and out-of-range leases', () => {
    expect(parse({ JOB_SCHEDULER: 'durable' })).toMatchObject({ JOB_SCHEDULER: 'durable' });
    expect(parse({ JOB_SCHEDULER: 'redis' })).toEqual([expect.stringMatching(/^JOB_SCHEDULER /)]);
    expect(parse({ JOB_LEASE_SECONDS: '89' })).toEqual([
      expect.stringMatching(/^JOB_LEASE_SECONDS /),
    ]);
    expect(parse({ JOB_LEASE_SECONDS: '601' })).toEqual([
      expect.stringMatching(/^JOB_LEASE_SECONDS /),
    ]);
    expect(parse({ JOB_RUN_RETENTION_DAYS: '0' })).toEqual([
      expect.stringMatching(/^JOB_RUN_RETENTION_DAYS /),
    ]);
  });

  it('validates OPS_USER_IDS like the other allowlist, without echoing values', () => {
    const id = randomUUID();
    const problems = parse({ OPS_USER_IDS: `${id},nope` });
    expect(problems).toEqual(['OPS_USER_IDS entry 2 is not a UUID']);
    expect(JSON.stringify(problems)).not.toContain(id.slice(0, 8));
  });
});
