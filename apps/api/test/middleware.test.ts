import { problemDetailsSchema } from '@pulsedesk/shared';
import express, { Router, type RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  accountRateLimits,
  authRateLimits,
  globalRateLimit,
} from '../src/http/middleware/rate-limit.ts';
import { LOGGED_REQUEST_HEADERS } from '../src/http/middleware/request-context.ts';
import { WEB_ORIGIN, buildTestApp } from './helpers.ts';

function pingRouter(): Router {
  const router = Router();
  router.get('/ping', (_req, res) => {
    res.json({ pong: true });
  });
  return router;
}

function pingRouterThatLogs(): Router {
  const router = Router();
  router.get('/ping', (req, res) => {
    req.log.info('handler ran');
    res.json({ pong: true });
  });
  return router;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('request IDs', () => {
  it('generates a server-side UUID when the client sends none', async () => {
    const { app, logs } = buildTestApp({ apiRouter: pingRouter() });
    const res = await request(app).get('/api/v1/ping').expect(200);
    expect(res.headers['x-request-id']).toMatch(UUID);
    const line = logs.lines.find((l) => l.msg === 'request completed');
    expect(line?.requestId).toBe(res.headers['x-request-id']);
    expect(line).not.toHaveProperty('clientRequestId');
  });

  it('never adopts a well-formed client ID as the canonical ID, but logs it separately', async () => {
    const { app, logs } = buildTestApp({ apiRouter: pingRouterThatLogs() });
    const res = await request(app)
      .get('/api/v1/ping')
      .set('X-Request-Id', 'edge-abc_123.4')
      .expect(200);
    expect(res.headers['x-request-id']).toMatch(UUID);
    expect(res.headers['x-request-id']).not.toBe('edge-abc_123.4');
    for (const msg of ['handler ran', 'request completed']) {
      const line = logs.lines.find((l) => l.msg === msg);
      expect(line?.requestId).toBe(res.headers['x-request-id']);
      expect(line?.clientRequestId).toBe('edge-abc_123.4');
    }
  });

  it('drops a malformed client ID entirely', async () => {
    const { app, logs } = buildTestApp({ apiRouter: pingRouter() });
    const res = await request(app)
      .get('/api/v1/ping')
      .set('X-Request-Id', 'bad id	with "quotes"')
      .expect(200);
    expect(res.headers['x-request-id']).toMatch(UUID);
    const line = logs.lines.find((l) => l.msg === 'request completed');
    expect(line).not.toHaveProperty('clientRequestId');
  });

  it('gives two requests that forge the same ID two different canonical IDs', async () => {
    const { app } = buildTestApp({ apiRouter: pingRouter() });
    const forged = '3f2a9c4e-0000-4000-8000-000000000000';
    const first = await request(app).get('/api/v1/ping').set('X-Request-Id', forged);
    const second = await request(app).get('/api/v1/ping').set('X-Request-Id', forged);
    expect(first.headers['x-request-id']).not.toBe(forged);
    expect(second.headers['x-request-id']).not.toBe(forged);
    expect(first.headers['x-request-id']).not.toBe(second.headers['x-request-id']);
  });

  it('uses the server ID in problem responses', async () => {
    const { app } = buildTestApp();
    const res = await request(app).get('/api/v1/nope').set('X-Request-Id', 'client-chosen');
    const problem = problemDetailsSchema.parse(res.body);
    expect(problem.requestId).toBe(res.headers['x-request-id']);
    expect(problem.requestId).toMatch(UUID);
  });
});

describe('log redaction', () => {
  it('never writes cookies or authorization headers to the logs', async () => {
    const { app, logs } = buildTestApp({ apiRouter: pingRouter() });

    await request(app)
      .get('/api/v1/ping')
      .set('Cookie', 'pd_sid=super-secret-session-token')
      .set('Authorization', 'Bearer super-secret-bearer')
      .expect(200);

    const text = logs.text();
    expect(text).toContain('request completed');
    expect(text).not.toContain('super-secret-session-token');
    expect(text).not.toContain('super-secret-bearer');
  });
});

describe('request header logging', () => {
  // Documentation-only addresses (RFC 5737 / RFC 3849) and made-up locations.
  const ADDRESS_HEADERS = {
    'X-Forwarded-For': '192.0.2.41, 198.51.100.42',
    'X-Real-IP': '192.0.2.43',
    'X-Vercel-Forwarded-For': '192.0.2.44',
    Forwarded: 'for="[2001:db8::45]";proto=https',
    'X-Vercel-IP-City': 'Testville-Unique-City',
    'X-Vercel-IP-Country': 'ZZ-unique-country',
    'X-Vercel-IP-Latitude': '12.3456789',
    'True-Client-IP': '198.51.100.46',
    'X-Client-IP': '198.51.100.47',
    'CF-Connecting-IP': '2001:db8::48',
  };

  it('logs only the allowlisted headers, never address or location headers', async () => {
    const { app, logs } = buildTestApp({
      env: { TRUST_PROXY_HOPS: '2' },
      apiRouter: pingRouterThatLogs(),
    });
    const req = request(app)
      .get('/api/v1/ping')
      .set('Origin', WEB_ORIGIN)
      .set('User-Agent', 'pulsedesk-test-agent/1.0')
      .set('X-Request-Id', 'edge-correlation-1');
    for (const [name, value] of Object.entries(ADDRESS_HEADERS)) req.set(name, value);
    await req.expect(200);

    const completed = logs.lines.find((l) => l.msg === 'request completed');
    const logged = (completed?.req as { headers: Record<string, unknown> }).headers;
    expect(
      Object.keys(logged).every((name) =>
        (LOGGED_REQUEST_HEADERS as readonly string[]).includes(name),
      ),
    ).toBe(true);
    // Approved fields are still there.
    expect(logged['user-agent']).toBe('pulsedesk-test-agent/1.0');
    expect(logged.origin).toBe(WEB_ORIGIN);
    expect(completed?.clientRequestId).toBe('edge-correlation-1');
    expect(logs.lines.find((l) => l.msg === 'handler ran')?.clientRequestId).toBe(
      'edge-correlation-1',
    );

    const text = logs.text();
    for (const [name, value] of Object.entries(ADDRESS_HEADERS)) {
      expect(text).not.toContain(name.toLowerCase());
      for (const part of value.split(/[ ,;="[\]]+/).filter((p) => p.length > 3)) {
        expect(text).not.toContain(part);
      }
    }
  });

  it('lists no header that carries credentials or addresses', () => {
    expect(LOGGED_REQUEST_HEADERS).toEqual([
      'host',
      'user-agent',
      'content-type',
      'content-length',
      'origin',
      'accept',
      'x-request-id',
    ]);
  });
});

describe('rate limiter console warnings', () => {
  // A selected X-Forwarded-For entry carrying a port is not a valid IP, which makes
  // express-rate-limit's ip validation print it (once per limiter) to the console.
  const INVALID_IP = '192.0.2.77:8443';

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function captureConsole() {
    const printed: string[] = [];
    const record = (...args: unknown[]) => {
      printed.push(
        args
          .map((a) => (a instanceof Error ? `${a.message} ${a.stack ?? ''}` : String(a)))
          .join(' '),
      );
    };
    vi.spyOn(console, 'error').mockImplementation(record);
    vi.spyOn(console, 'warn').mockImplementation(record);
    return printed;
  }

  async function hit(limiter: RequestHandler) {
    const app = express();
    app.set('trust proxy', 1);
    app.use(limiter, (_req, res) => {
      res.status(204).end();
    });
    await request(app).get('/').set('X-Forwarded-For', INVALID_IP).expect(204);
  }

  it('would print the address with the library default (control)', async () => {
    const printed = captureConsole();
    await hit(rateLimit({ windowMs: 60_000, limit: 10 }));
    expect(printed.join('\n')).toContain('192.0.2.77');
  });

  it('never prints the address from any of the API limiters', async () => {
    const printed = captureConsole();
    const ipLimiters = [
      globalRateLimit(10),
      ...authRateLimits(10).login,
      ...authRateLimits(10).register,
      ...accountRateLimits(10),
    ];
    for (const limiter of ipLimiters) await hit(limiter);
    expect(printed.join('\n')).not.toContain('192.0.2.77');
  });

  it('keeps every other validation on', async () => {
    const printed = captureConsole();
    // trust proxy = true is a permissive setting the library still warns about.
    const app = express();
    app.set('trust proxy', true);
    app.use(globalRateLimit(10), (_req, res) => {
      res.status(204).end();
    });
    await request(app).get('/').set('X-Forwarded-For', '192.0.2.78').expect(204);
    expect(printed.join('\n')).toContain('ERR_ERL_PERMISSIVE_TRUST_PROXY');
    expect(printed.join('\n')).not.toContain('192.0.2.78');
  });
});

describe('rate limiting', () => {
  it('returns RATE_LIMITED problems with standard headers once the budget is spent', async () => {
    const { app } = buildTestApp({
      env: { RATE_LIMIT_GLOBAL_PER_MINUTE: '3' },
      apiRouter: pingRouter(),
    });

    for (let i = 0; i < 3; i++) {
      await request(app).get('/api/v1/ping').expect(200);
    }
    const res = await request(app).get('/api/v1/ping');

    expect(res.status).toBe(429);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(problemDetailsSchema.parse(res.body).code).toBe('RATE_LIMITED');
    expect(res.headers.ratelimit).toBeDefined();
    expect(res.headers['retry-after']).toBeDefined();
  });
});

describe('CORS', () => {
  it('allows the configured web origin with credentials', async () => {
    const { app } = buildTestApp({ apiRouter: pingRouter() });
    const res = await request(app).get('/api/v1/ping').set('Origin', WEB_ORIGIN).expect(200);
    expect(res.headers['access-control-allow-origin']).toBe(WEB_ORIGIN);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('gives other origins no CORS grant', async () => {
    const { app } = buildTestApp({ apiRouter: pingRouter() });
    const res = await request(app)
      .get('/api/v1/ping')
      .set('Origin', 'https://evil.example')
      .expect(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('answers preflight requests for the allowed origin', async () => {
    const { app } = buildTestApp();
    const res = await request(app)
      .options('/api/v1/anything')
      .set('Origin', WEB_ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-methods']).toContain('POST');
  });
});

describe('API responses', () => {
  it('are marked uncacheable', async () => {
    const { app } = buildTestApp({ apiRouter: pingRouter() });
    const res = await request(app).get('/api/v1/ping').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});
