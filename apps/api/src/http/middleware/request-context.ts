import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RequestHandler } from 'express';
import { pinoHttp } from 'pino-http';
import type { Logger } from '../../lib/logger.ts';

export const REQUEST_ID_HEADER = 'X-Request-Id';

/**
 * The only request headers written to logs. Anything else (cookies, credentials, and every
 * header a proxy may add with client addresses or locations, such as X-Forwarded-For or
 * X-Vercel-IP-City) is left out entirely; logger.ts redaction remains a second layer.
 */
export const LOGGED_REQUEST_HEADERS = [
  'host',
  'user-agent',
  'content-type',
  'content-length',
  'origin',
  'accept',
  'x-request-id',
] as const;

function loggedHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const name of LOGGED_REQUEST_HEADERS) {
    if (headers[name] !== undefined) kept[name] = headers[name];
  }
  return kept;
}

/** A client's own correlation ID is kept only when short and URL-safe, so it can't inject into logs. */
const SAFE_CLIENT_REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The client's `X-Request-Id`, if well formed. It is recorded beside the canonical ID (as
 * `clientRequestId` in logs) to help correlate a support report, but it is never the
 * canonical ID: a client could otherwise reuse or forge IDs that end up in audit entries.
 */
export function clientRequestIdOf(inbound: string | string[] | undefined): string | undefined {
  const candidate = Array.isArray(inbound) ? inbound[0] : inbound;
  return candidate !== undefined && SAFE_CLIENT_REQUEST_ID.test(candidate) ? candidate : undefined;
}

/**
 * Assigns `req.id`, a server-generated UUID used in logs, problem responses and audit
 * entries, and echoes it as `X-Request-Id`. Attaches a child logger (`req.log`) that stamps
 * every line with it (and with the client's own ID, when one was sent). Logs one line per
 * completed request.
 */
export function requestContext(logger: Logger): RequestHandler[] {
  const httpLogger = pinoHttp({
    logger,
    genReqId(_req: IncomingMessage, res: ServerResponse) {
      const id = randomUUID();
      res.setHeader(REQUEST_ID_HEADER, id);
      return id;
    },
    customProps(req: IncomingMessage) {
      const clientRequestId = clientRequestIdOf(req.headers['x-request-id']);
      return clientRequestId === undefined ? {} : { clientRequestId };
    },
    customAttributeKeys: { reqId: 'requestId' },
    // Bind only `requestId` (not the whole request) to `req.log`, so every line a handler
    // logs carries a flat, searchable request ID.
    quietReqLogger: true,
    customLogLevel(_req, res, error) {
      if (error || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
    // Liveness probes would otherwise dominate the logs.
    autoLogging: { ignore: (req) => req.url === '/health' },
    serializers: {
      req: (req: {
        id: unknown;
        method: string;
        url: string;
        headers: Record<string, unknown>;
      }) => ({
        id: req.id,
        method: req.method,
        url: req.url,
        headers: loggedHeaders(req.headers),
      }),
      res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
    },
  });
  // With quietReqLogger, pino-http puts customProps on the completion line only; bind the
  // client's ID onto `req.log` too, so lines written by handlers carry it as well.
  const bindClientRequestId: RequestHandler = (req, _res, next) => {
    const clientRequestId = clientRequestIdOf(req.headers['x-request-id']);
    if (clientRequestId !== undefined) req.log = req.log.child({ clientRequestId });
    next();
  };
  return [httpLogger, bindClientRequestId];
}
