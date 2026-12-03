import { isIP } from 'node:net';
import { ACCOUNT_SESSION_LIST_LIMIT, type AccountSession } from '@pulsedesk/shared';

/** The stored columns a session list entry is built from. Never the token hash. */
export type SessionRow = {
  id: string;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  ipAddress: string | null;
  userAgent: string | null;
};

const USER_AGENT_MAX = 200;
const IP_ADDRESS_MAX = 45;

// Order matters: Edge, Opera and Samsung Internet also claim to be Chrome, and Chrome
// claims to be Safari.
const BROWSERS: [RegExp, string][] = [
  [/\bEdg(?:e|A|iOS)?\//, 'Edge'],
  [/\b(?:OPR|Opera)\//, 'Opera'],
  [/\bSamsungBrowser\//, 'Samsung Internet'],
  [/\b(?:Firefox|FxiOS)\//, 'Firefox'],
  [/\b(?:Chrome|CriOS|Chromium)\//, 'Chrome'],
  [/\bVersion\/[\d.]+.*\bSafari\//, 'Safari'],
];

// iPadOS 13+ reports itself as macOS; it can't be told apart server-side, so it shows as macOS.
const SYSTEMS: [RegExp, string][] = [
  [/\b(?:iPhone|iPod)\b/, 'iOS'],
  [/\biPad\b/, 'iPadOS'],
  [/\bAndroid\b/, 'Android'],
  [/\bCrOS\b/, 'ChromeOS'],
  [/\bWindows\b/, 'Windows'],
  [/\bMac OS X\b|\bMacintosh\b/, 'macOS'],
  [/\bLinux\b/, 'Linux'],
];

function firstMatch(table: [RegExp, string][], userAgent: string): string | undefined {
  return table.find(([pattern]) => pattern.test(userAgent))?.[1];
}

/**
 * A short, human description of a stored User-Agent, e.g. "Chrome on Windows". Anything not
 * recognized (an API client, a bot) falls back to the header itself, without control
 * characters and cut to the contract's length; empty means unknown (null).
 */
export function describeUserAgent(userAgent: string | null): string | null {
  if (userAgent === null) return null;
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const clean = userAgent.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (clean === '') return null;

  const browser = firstMatch(BROWSERS, clean);
  const system = firstMatch(SYSTEMS, clean);
  if (browser !== undefined && system !== undefined) return `${browser} on ${system}`;
  if (browser !== undefined) return browser;
  if (system !== undefined) return `Browser on ${system}`;
  return clean.slice(0, USER_AGENT_MAX).trimEnd();
}

/** The stored address if it is a valid IP the contract can carry; otherwise unknown (null). */
export function presentIpAddress(ipAddress: string | null): string | null {
  if (ipAddress === null || ipAddress.length > IP_ADDRESS_MAX) return null;
  return isIP(ipAddress) === 0 ? null : ipAddress;
}

const latest = (a: Date, b: Date) => (a > b ? a : b);
const earliest = (a: Date, b: Date) => (a < b ? a : b);

/**
 * Builds the response entry field by field, so no stored column (token hash, user ID,
 * active organization) can pass through. `createdAt` comes from the database clock and
 * `lastSeenAt` from the API's, so lastSeenAt is clamped to never precede createdAt.
 */
export function toAccountSession(
  row: SessionRow,
  currentSessionId: string,
  idleTimeoutMs: number,
): AccountSession {
  const lastSeenAt = latest(row.lastSeenAt, row.createdAt);
  const idleExpiresAt = earliest(new Date(lastSeenAt.getTime() + idleTimeoutMs), row.expiresAt);
  return {
    id: row.id,
    current: row.id === currentSessionId,
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: lastSeenAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    idleExpiresAt: idleExpiresAt.toISOString(),
    userAgent: describeUserAgent(row.userAgent),
    ipAddress: presentIpAddress(row.ipAddress),
  };
}

/** Most recently active first; ties broken by ID so the order is stable. */
function byRecentActivity(a: SessionRow, b: SessionRow): number {
  return b.lastSeenAt.getTime() - a.lastSeenAt.getTime() || (a.id < b.id ? -1 : 1);
}

/**
 * The list a user sees: the current session always, plus the most recently active others up
 * to the cap. `others` may contain the current session or exceed the cap; both are handled
 * here, so exactly one entry is current and there are never more than the limit.
 */
export function selectSessionList(
  current: SessionRow,
  others: readonly SessionRow[],
  limit = ACCOUNT_SESSION_LIST_LIMIT,
): SessionRow[] {
  const rest = others
    .filter((row) => row.id !== current.id)
    .sort(byRecentActivity)
    .slice(0, Math.max(0, limit - 1));
  return [current, ...rest].sort(byRecentActivity);
}
