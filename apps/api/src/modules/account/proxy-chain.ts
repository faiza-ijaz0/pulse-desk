import { isIP } from 'node:net';
import type { Request, RequestHandler } from 'express';
import { getAuth } from '../../http/auth-context.ts';

/**
 * TEMPORARY diagnostic (docs/deployment.md, "Client IPs and `TRUST_PROXY_HOPS`"): describes the
 * proxy chain in front of this request so the production hop count can be measured, then it is
 * removed. It answers with integers, booleans and nulls only: never an address, a hash of one,
 * a header value or anything else that identifies a visitor. Nothing here is logged.
 *
 * Operators only: callable just by the signed-in users listed in PROXY_DIAGNOSTIC_USER_IDS
 * (empty by default, which disables it). Everyone else falls through to the standard 404, so
 * the route is indistinguishable from one that doesn't exist.
 */

/** The forged entry a measurement request adds (RFC 5737 documentation range: never a real host). */
export const PROXY_CHAIN_MARKER = '203.0.113.9';

/** Positions are 1-based, counted from the left of X-Forwarded-For; 0 is the direct peer. */
export type ProxyChainReport = {
  /** X-Forwarded-For entries the API received, counted exactly as Express counts them. */
  forwardedEntries: number;
  /** The app's `trust proxy` hop count, or null if it is not a number. */
  trustedHops: number | null;
  /**
   * The entry Express chose as `req.ip`: 0 for the direct peer, otherwise its position. Null if
   * Express's own result couldn't be matched to the parsed chain (then nothing is claimed).
   */
  selectedPosition: number | null;
  /** Leftmost position of PROXY_CHAIN_MARKER, or null if the chain doesn't contain it. */
  markerPosition: number | null;
  /**
   * Rightmost entry equal to the client address Vercel reports (`x-vercel-forwarded-for`,
   * else `x-real-ip`), or null if neither holds exactly one valid address or none matches.
   */
  vercelClientPosition: number | null;
  vercelForwardedForPresent: boolean;
  realIpPresent: boolean;
};

/**
 * X-Forwarded-For entries left to right, split exactly as Express's `forwarded` module does:
 * at commas, trimming surrounding spaces (only spaces), dropping empty items. Node already joins
 * a repeated header into one comma-separated value.
 */
export function forwardedForEntries(header: string | string[] | undefined): string[] {
  const value = Array.isArray(header) ? header.join(',') : (header ?? '');
  return value
    .split(',')
    .map((entry) => entry.replace(/^ +| +$/g, ''))
    .filter((entry) => entry !== '');
}

/** Lower-cased, with an IPv4-mapped IPv6 prefix removed, so equal addresses compare equal. */
function normalize(address: string): string {
  const lower = address.toLowerCase();
  const mapped = lower.startsWith('::ffff:') ? lower.slice('::ffff:'.length) : undefined;
  return mapped !== undefined && isIP(mapped) === 4 ? mapped : lower;
}

/** The single valid address a header holds, or undefined (absent, a list, malformed). */
function singleAddress(header: string | string[] | undefined): string | undefined {
  if (header === undefined) return undefined;
  const entries = forwardedForEntries(header);
  const [only] = entries;
  return entries.length === 1 && only !== undefined && isIP(only) !== 0 ? only : undefined;
}

/**
 * Which entry Express itself selected. `req.ips` is Express's trusted chain (client first,
 * direct peer removed), so it is the tail of the parsed entries starting at the selected one,
 * and `req.ip` is its first element (or the direct peer when it is empty). Both are checked
 * against the parse; any disagreement yields null rather than a guess.
 */
function selectedPositionOf(req: Request, entries: string[]): number | null {
  const chosen = req.ips;
  if (chosen.length === 0) return req.ip === req.socket.remoteAddress ? 0 : null;
  if (chosen.length > entries.length) return null;
  const position = entries.length - chosen.length + 1;
  const tail = entries.slice(position - 1);
  const matches = tail.every((entry, i) => entry === chosen[i]) && req.ip === chosen[0];
  return matches ? position : null;
}

export function describeProxyChain(req: Request): ProxyChainReport {
  const entries = forwardedForEntries(req.headers['x-forwarded-for']);
  const trust: unknown = req.app.get('trust proxy');

  const marker = entries.indexOf(PROXY_CHAIN_MARKER);

  const vercelHeader = req.headers['x-vercel-forwarded-for'];
  const realIpHeader = req.headers['x-real-ip'];
  const visitor = singleAddress(vercelHeader) ?? singleAddress(realIpHeader);
  let visitorIndex = -1;
  if (visitor !== undefined) {
    const wanted = normalize(visitor);
    for (let i = entries.length - 1; i >= 0; i--) {
      if (normalize(entries[i] ?? '') === wanted) {
        visitorIndex = i;
        break;
      }
    }
  }

  return {
    forwardedEntries: entries.length,
    trustedHops: typeof trust === 'number' ? trust : null,
    selectedPosition: selectedPositionOf(req, entries),
    markerPosition: marker === -1 ? null : marker + 1,
    vercelClientPosition: visitorIndex === -1 ? null : visitorIndex + 1,
    vercelForwardedForPresent: vercelHeader !== undefined,
    realIpPresent: realIpHeader !== undefined,
  };
}

/**
 * GET /account/proxy-chain. TEMPORARY: see the module comment. Answers only an allowlisted
 * signed-in user; any other request (signed out, not listed, list empty) calls `next()`, so
 * the standard 404 handler responds exactly as for an unknown route.
 */
export function proxyChainDiagnostic(allowedUserIds: readonly string[]): RequestHandler {
  const allowed = new Set(allowedUserIds.map((id) => id.toLowerCase()));
  return (req, res, next) => {
    const userId = getAuth(req)?.user.id.toLowerCase();
    if (userId === undefined || !allowed.has(userId)) {
      next();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(describeProxyChain(req));
  };
}
