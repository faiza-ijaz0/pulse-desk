import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { isIP } from 'node:net';
import { Router, type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { setAuth } from '../src/http/auth-context.ts';
import { PROXY_SECRET_HEADER } from '../src/http/middleware/proxy-secret.ts';
import {
  PROXY_CHAIN_MARKER,
  forwardedForEntries,
  proxyChainDiagnostic,
} from '../src/modules/account/proxy-chain.ts';
import { parseEnv } from '../src/config/env.ts';
import { TEST_ENV_DEFAULTS, WEB_ORIGIN, buildTestApp, testEnv } from './helpers.ts';

// Documentation-only addresses (RFC 5737 / RFC 3849): never real hosts.
const CHAIN = ['192.0.2.11', '198.51.100.12', '192.0.2.13', '198.51.100.14'];
const VISITOR_V6 = '2001:db8::21';
const SECRET = 'unit-test-proxy-secret_0123456789abcdefghij';

// Random per run: no real user ID appears anywhere in the tests.
const OPERATOR_ID = randomUUID();
const OTHER_ID = randomUUID();

const userWith = (id: string) => ({
  id,
  email: 'probe@example.test',
  name: 'Probe',
  createdAt: new Date(0).toISOString(),
});

type Caller = 'operator' | 'other' | 'signed-out';

/**
 * The diagnostic as account.routes.ts mounts it, fed by the parsed PROXY_DIAGNOSTIC_USER_IDS
 * (the operator by default; pass `PROXY_DIAGNOSTIC_USER_IDS: ''` to leave it unset), plus a
 * test-only route reporting Express's raw `req.ip`, so positions are checked against what
 * Express actually selected rather than against a formula. `x-test-caller` picks who is
 * signed in.
 */
function setup(overrides: Record<string, string> = {}) {
  const env: Record<string, string> = { PROXY_DIAGNOSTIC_USER_IDS: OPERATOR_ID, ...overrides };
  const fakeAuthenticate: RequestHandler = (req, _res, next) => {
    const caller = (req.get('x-test-caller') ?? 'operator') as Caller;
    if (caller !== 'signed-out') {
      setAuth(req, {
        sessionId: randomUUID(),
        user: userWith(caller === 'operator' ? OPERATOR_ID : OTHER_ID),
        activeOrganizationId: null,
        expiresAt: new Date(Date.now() + 3600_000),
      });
    }
    next();
  };
  const apiRouter = Router();
  apiRouter.use(fakeAuthenticate);
  apiRouter.get(
    '/account/proxy-chain',
    proxyChainDiagnostic(testEnv(env).PROXY_DIAGNOSTIC_USER_IDS),
  );
  apiRouter.get('/test-only/ip', (req, res) => {
    res.json({ ip: req.ip ?? null });
  });
  const { app, logs } = buildTestApp({ env, apiRouter });
  const get = (path: string, caller: Caller = 'operator') => {
    const req = request(app)
      .get(`/api/v1${path}`)
      .set('Origin', WEB_ORIGIN)
      .set('x-test-caller', caller);
    const secret = env.PROXY_SHARED_SECRET;
    return secret === undefined ? req : req.set(PROXY_SECRET_HEADER, secret);
  };
  return { app, logs, get };
}

/** The response matches the standard 404 for an unknown route, apart from the echoed path. */
async function expectStandardNotFound(
  res: request.Response,
  get: (path: string, caller?: Caller) => request.Test,
  caller: Caller,
) {
  const unknown = await get('/account/no-such-route', caller);
  expect(unknown.status).toBe(404);
  expect(res.status).toBe(404);
  const normalize = (r: request.Response) =>
    JSON.stringify(r.body)
      .replaceAll(/"requestId":"[^"]*"/g, '')
      .replaceAll('/account/proxy-chain', '/X')
      .replaceAll('/account/no-such-route', '/X');
  expect(normalize(res)).toBe(normalize(unknown));
  expect(res.headers['cache-control']).toBe(unknown.headers['cache-control']);
  expect(JSON.stringify(res.body)).not.toMatch(/forwardedEntries|trustedHops|Position/);
}

/** Every value is an integer, a boolean or null; no string anywhere, so no address. */
function expectIntegersOnly(body: unknown) {
  expect(typeof body).toBe('object');
  for (const value of Object.values(body as Record<string, unknown>)) {
    expect(value === null || typeof value === 'boolean' || Number.isInteger(value)).toBe(true);
  }
  const json = JSON.stringify(body);
  for (const token of json.split(/[^0-9a-fA-F:.]+/)) expect(isIP(token)).toBe(0);
  for (const address of [...CHAIN, VISITOR_V6, PROXY_CHAIN_MARKER, '127.0.0.1', '::1']) {
    expect(json).not.toContain(address);
  }
}

describe('forwardedForEntries', () => {
  it('splits as Express does: commas, spaces trimmed, empty items dropped', () => {
    expect(forwardedForEntries(undefined)).toEqual([]);
    expect(forwardedForEntries('')).toEqual([]);
    expect(forwardedForEntries(' , ,')).toEqual([]);
    expect(forwardedForEntries(' 192.0.2.1 ,,198.51.100.2 ')).toEqual([
      '192.0.2.1',
      '198.51.100.2',
    ]);
    expect(forwardedForEntries(['192.0.2.1', '198.51.100.2'])).toEqual([
      '192.0.2.1',
      '198.51.100.2',
    ]);
    expect(forwardedForEntries('garbage, 192.0.2.1')).toEqual(['garbage', '192.0.2.1']);
  });
});

describe('GET /account/proxy-chain', () => {
  const cases = [0, 1, 2].flatMap((hops) => [0, 1, 2, 3, 4].map((length) => ({ hops, length })));

  it.each(cases)(
    'reports the entry Express selected with $hops trusted hops and $length entries',
    async ({ hops, length }) => {
      const { get } = setup({ TRUST_PROXY_HOPS: String(hops) });
      const chain = CHAIN.slice(0, length);
      const withChain = (path: string) => {
        const req = get(path);
        return length > 0 ? req.set('X-Forwarded-For', chain.join(', ')) : req;
      };

      const res = await withChain('/account/proxy-chain').expect(200);
      expectIntegersOnly(res.body);
      expect(res.headers['cache-control']).toBe('no-store');

      // Ground truth from Express itself: the address req.ip holds for the same request.
      const { ip } = (await withChain('/test-only/ip').expect(200)).body as { ip: string };
      const selectedIndex = chain.indexOf(ip);
      const actual = selectedIndex === -1 ? 0 : selectedIndex + 1;
      if (actual === 0) expect(ip.replace(/^::ffff:/, '')).toMatch(/^(127\.0\.0\.1|::1)$/);

      expect(res.body).toEqual({
        forwardedEntries: length,
        trustedHops: hops,
        selectedPosition: actual,
        markerPosition: null,
        vercelClientPosition: null,
        vercelForwardedForPresent: false,
        realIpPresent: false,
      });
      // And the documented rule, for these cases: n - N + 1 when 1 <= N <= n, else the extremes.
      const expected = hops === 0 || length === 0 ? 0 : length - Math.min(hops, length) + 1;
      expect(actual).toBe(expected);
    },
  );

  it('finds the marker at its position, and reports null without it', async () => {
    const { get } = setup({ TRUST_PROXY_HOPS: '2' });
    const marked = await get('/account/proxy-chain')
      .set('X-Forwarded-For', `${PROXY_CHAIN_MARKER}, ${CHAIN[0]}, ${CHAIN[1]}`)
      .expect(200);
    expect(marked.body).toMatchObject({
      forwardedEntries: 3,
      markerPosition: 1,
      selectedPosition: 2,
    });
    expectIntegersOnly(marked.body);

    const middle = await get('/account/proxy-chain')
      .set('X-Forwarded-For', `${CHAIN[0]}, ${PROXY_CHAIN_MARKER}, ${CHAIN[1]}, ${CHAIN[2]}`)
      .expect(200);
    expect(middle.body).toMatchObject({ forwardedEntries: 4, markerPosition: 2 });

    const unmarked = await get('/account/proxy-chain')
      .set('X-Forwarded-For', `${CHAIN[0]}, ${CHAIN[1]}`)
      .expect(200);
    expect(unmarked.body).toMatchObject({ forwardedEntries: 2, markerPosition: null });
  });

  it('locates the address Vercel reports, and handles it missing, unmatched or malformed', async () => {
    const { get } = setup({ TRUST_PROXY_HOPS: '1' });
    const xff = `${PROXY_CHAIN_MARKER}, ${CHAIN[0]}, ${CHAIN[1]}`;
    const probe = (headers: Record<string, string>) => {
      const req = get('/account/proxy-chain').set('X-Forwarded-For', xff);
      for (const [name, value] of Object.entries(headers)) req.set(name, value);
      return req.expect(200).then((res) => {
        expectIntegersOnly(res.body);
        return res.body as Record<string, unknown>;
      });
    };

    expect(await probe({ 'x-vercel-forwarded-for': CHAIN[0] ?? '' })).toMatchObject({
      vercelClientPosition: 2,
      vercelForwardedForPresent: true,
      realIpPresent: false,
    });
    // x-real-ip is the fallback when x-vercel-forwarded-for is absent.
    expect(await probe({ 'x-real-ip': CHAIN[1] ?? '' })).toMatchObject({
      vercelClientPosition: 3,
      vercelForwardedForPresent: false,
      realIpPresent: true,
    });
    expect(await probe({})).toMatchObject({
      vercelClientPosition: null,
      vercelForwardedForPresent: false,
      realIpPresent: false,
    });
    // Present but matching no entry.
    expect(await probe({ 'x-vercel-forwarded-for': '192.0.2.250' })).toMatchObject({
      vercelClientPosition: null,
      vercelForwardedForPresent: true,
    });
    // Malformed or a list: no single address, so no position (never a guess).
    for (const bad of ['not-an-address', `${CHAIN[0]}, ${CHAIN[1]}`, '']) {
      expect(await probe({ 'x-vercel-forwarded-for': bad })).toMatchObject({
        vercelClientPosition: null,
        vercelForwardedForPresent: true,
      });
    }
    // An IPv4-mapped IPv6 form of an entry still matches it.
    expect(await probe({ 'x-vercel-forwarded-for': `::ffff:${CHAIN[1] ?? ''}` })).toMatchObject({
      vercelClientPosition: 3,
    });
  });

  it('matches IPv6 entries case-insensitively', async () => {
    const { get } = setup({ TRUST_PROXY_HOPS: '1' });
    const res = await get('/account/proxy-chain')
      .set('X-Forwarded-For', `${VISITOR_V6.toUpperCase()}, ${CHAIN[0]}`)
      .set('x-vercel-forwarded-for', VISITOR_V6)
      .expect(200);
    expect(res.body).toMatchObject({ forwardedEntries: 2, vercelClientPosition: 1 });
    expectIntegersOnly(res.body);
  });

  it('counts a repeated X-Forwarded-For header as one joined chain, as Express does', async () => {
    const { app } = setup({ TRUST_PROXY_HOPS: '1' });
    // Two separate header lines on the wire (supertest would join them itself): Node merges
    // them into one comma-separated value before Express or the diagnostic sees it.
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const fetchJson = (path: string) =>
      new Promise<unknown>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: `/api/v1${path}` }, (res) => {
          let data = '';
          res.on('data', (chunk: Buffer) => (data += chunk.toString()));
          res.on('end', () => {
            resolve(JSON.parse(data));
          });
        });
        req.setHeader('Origin', WEB_ORIGIN);
        req.setHeader('X-Forwarded-For', [CHAIN[0] ?? '', `${CHAIN[1]}, ${CHAIN[2]}`]);
        req.on('error', reject);
        req.end();
      });
    try {
      const { ip } = (await fetchJson('/test-only/ip')) as { ip: string };
      expect(ip).toBe(CHAIN[2]);
      const body = await fetchJson('/account/proxy-chain');
      expect(body).toMatchObject({ forwardedEntries: 3, selectedPosition: 3 });
      expectIntegersOnly(body);
    } finally {
      server.close();
    }
  });

  it('counts malformed entries exactly as Express does', async () => {
    const { get } = setup({ TRUST_PROXY_HOPS: '2' });
    const res = await get('/account/proxy-chain')
      .set('X-Forwarded-For', `${CHAIN[0]}, unknown, ${CHAIN[1]}`)
      .expect(200);
    // Express selects "unknown" here (numeric trust doesn't validate addresses); the report
    // gives its position, never its value.
    expect(res.body).toMatchObject({ forwardedEntries: 3, selectedPosition: 2 });
    expectIntegersOnly(res.body);
  });

  it('answers the standard 404 when signed out', async () => {
    const { get } = setup();
    await expectStandardNotFound(
      await get('/account/proxy-chain', 'signed-out'),
      get,
      'signed-out',
    );
  });

  it('answers the standard 404 to a signed-in user who is not an operator', async () => {
    const { get } = setup();
    await expectStandardNotFound(await get('/account/proxy-chain', 'other'), get, 'other');
  });

  it('answers the standard 404 to everyone while the allowlist is unset or empty', async () => {
    for (const disabled of [
      { PROXY_DIAGNOSTIC_USER_IDS: '' },
      { PROXY_DIAGNOSTIC_USER_IDS: ' , ' },
    ]) {
      const { get } = setup(disabled);
      for (const caller of ['operator', 'other', 'signed-out'] as const) {
        await expectStandardNotFound(await get('/account/proxy-chain', caller), get, caller);
      }
    }
  });

  it('answers an operator listed among others, whatever the case of the configured ID', async () => {
    const { get } = setup({
      PROXY_DIAGNOSTIC_USER_IDS: ` ${OTHER_ID.toUpperCase()} ,${OPERATOR_ID.toUpperCase()} `,
    });
    const res = await get('/account/proxy-chain').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expectIntegersOnly(res.body);
  });

  it('answers 403 without the proxy secret, and 200 with it', async () => {
    const { app, get } = setup({ PROXY_SHARED_SECRET: SECRET, TRUST_PROXY_HOPS: '1' });
    // Even the operator's request is refused before the allowlist is consulted.
    const res = await request(app)
      .get('/api/v1/account/proxy-chain')
      .set('Origin', WEB_ORIGIN)
      .set('x-test-caller', 'operator')
      .set('X-Forwarded-For', CHAIN[0] ?? '');
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toMatch(/forwardedEntries/);
    await get('/account/proxy-chain').expect(200);
  });

  it('keeps every forwarded address and header out of the logs', async () => {
    const { get, logs } = setup({ TRUST_PROXY_HOPS: '2' });
    await get('/account/proxy-chain')
      .set('X-Forwarded-For', `${PROXY_CHAIN_MARKER}, ${CHAIN[0]}, ${CHAIN[1]}`)
      .set('x-vercel-forwarded-for', CHAIN[0] ?? '')
      .set('x-real-ip', CHAIN[2] ?? '')
      .set('Forwarded', `for=${CHAIN[3]};proto=https`)
      .expect(200);
    // The request was logged, without any forwarding header (only allowlisted ones are kept).
    const line = logs.lines.find((l) => (l.req as { url?: string } | undefined)?.url);
    expect(line).toBeDefined();
    const headers = (line?.req as { headers: Record<string, unknown> }).headers;
    for (const name of ['x-forwarded-for', 'x-vercel-forwarded-for', 'x-real-ip', 'forwarded']) {
      expect(headers).not.toHaveProperty(name);
    }
    const text = logs.text();
    for (const address of [...CHAIN, PROXY_CHAIN_MARKER]) expect(text).not.toContain(address);
    expect(text).not.toContain('proto=https');
    expect(text).not.toMatch(/forwardedEntries|selectedPosition/);
  });
});

describe('PROXY_DIAGNOSTIC_USER_IDS', () => {
  const parse = (value?: string) => {
    const result = parseEnv({
      ...TEST_ENV_DEFAULTS,
      ...(value !== undefined && { PROXY_DIAGNOSTIC_USER_IDS: value }),
    });
    return result.ok ? result.env.PROXY_DIAGNOSTIC_USER_IDS : result.problems;
  };
  const ids = Array.from({ length: 6 }, () => randomUUID());

  it('is empty (disabled) when unset or empty', () => {
    expect(parse()).toEqual([]);
    expect(parse('')).toEqual([]);
    expect(parse(' , ,')).toEqual([]);
  });

  it('trims, lower-cases and deduplicates valid UUIDs', () => {
    const [a = '', b = ''] = ids;
    expect(parse(a)).toEqual([a]);
    expect(parse(`  ${a} ,\t${b.toUpperCase()}  `)).toEqual([a, b]);
    expect(parse(`${a},${a.toUpperCase()}, ${a}`)).toEqual([a]);
  });

  it('rejects an invalid entry without echoing any value', () => {
    const [a = ''] = ids;
    for (const bad of ['not-a-uuid', `${a},12345`, a.slice(0, -1), `${a}x`]) {
      const problems = parse(bad);
      expect(problems).toEqual([
        expect.stringMatching(/^PROXY_DIAGNOSTIC_USER_IDS entry \d+ is not a UUID$/),
      ]);
      expect(JSON.stringify(problems)).not.toContain(a.slice(0, 8));
    }
  });

  it('accepts at most 5 distinct IDs, counting duplicates once', () => {
    expect(parse(ids.slice(0, 5).join(','))).toHaveLength(5);
    expect(parse([...ids.slice(0, 5), ids[0]].join(','))).toHaveLength(5);
    expect(parse(ids.join(','))).toEqual([
      'PROXY_DIAGNOSTIC_USER_IDS must list at most 5 distinct user IDs',
    ]);
  });
});
