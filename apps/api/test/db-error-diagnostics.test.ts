import { Prisma } from '@pulsedesk/db';
import { Router } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { describeLoggedError, maskDatabaseMessage } from './db-error-diagnostics.ts';
import { WEB_ORIGIN, buildTestApp } from './helpers.ts';

/** The adapter's error, as @prisma/driver-adapter-utils builds it: payload kept as `cause`. */
class DriverAdapterError extends Error {
  override name = 'DriverAdapterError';
  override cause: Record<string, unknown>;
  constructor(payload: Record<string, unknown>) {
    super(typeof payload.originalMessage === 'string' ? payload.originalMessage : 'postgres');
    this.cause = payload;
  }
}

/** A raw row-lock query the database aborted, shaped as Prisma Client reports it (P2010). */
function rawQueryFailure(originalCode: string, originalMessage: string) {
  return new Prisma.PrismaClientKnownRequestError('Raw query failed.', {
    code: 'P2010',
    clientVersion: 'test',
    meta: {
      driverAdapterError: new DriverAdapterError({
        kind: 'postgres',
        originalCode,
        originalMessage,
      }),
    },
  });
}

/** The server's own error line for one request that threw `error`, via the real error handler. */
async function loggedLineFor(error: unknown) {
  const router = Router();
  router.post('/fail', () => {
    throw error;
  });
  const { app, logs } = buildTestApp({ apiRouter: router });
  const res = await request(app).post('/api/v1/fail').set('Origin', WEB_ORIGIN);
  expect(res.status).toBe(500);
  const requestId = (res.body as { requestId?: unknown }).requestId;
  return logs.lines.find((line) => line.requestId === requestId && 'errorCode' in line);
}

describe('describeLoggedError', () => {
  it('reads the SQLSTATE and database message of a P2010 from the logged error line', async () => {
    const line = await loggedLineFor(
      rawQueryFailure('55P03', 'canceling statement due to lock timeout'),
    );
    expect(describeLoggedError(line)).toBe(
      'errorCode="P2010" sqlState="55P03" kind="postgres" dbError="canceling statement due to lock timeout"',
    );
  });

  it('keeps the old format for errors without a database cause, and for no line at all', async () => {
    expect(describeLoggedError(await loggedLineFor(new Error('boom')))).toBe(
      'errorCode="UNHANDLED"',
    );
    expect(describeLoggedError(undefined)).toBe('errorCode="none"');
    expect(
      describeLoggedError({ errorCode: 'P2010', err: { meta: { driverAdapterError: 1 } } }),
    ).toBe('errorCode="P2010"');
  });

  it('never prints the query, its parameters or other error fields', async () => {
    const error = rawQueryFailure('40P01', 'deadlock detected');
    Object.assign(error.meta!, { query: 'SELECT 1 WHERE "id" = $1', params: ['secret-id'] });
    const described = describeLoggedError(await loggedLineFor(error));
    expect(described).toBe(
      'errorCode="P2010" sqlState="40P01" kind="postgres" dbError="deadlock detected"',
    );
    expect(described).not.toMatch(/SELECT|secret-id/);
  });
});

describe('maskDatabaseMessage', () => {
  it.each([
    [
      'invalid input syntax for type uuid: "not-a-uuid"',
      'invalid input syntax for type uuid: "[value]"',
    ],
    [
      'invalid input value for enum "Role": "ROOT"',
      'invalid input value for enum "Role": "[value]"',
    ],
    [
      'value "99999999999" is out of range for type integer',
      'value "[value]" is out of range for type integer',
    ],
    ['relation "Ticket" does not exist', 'relation "Ticket" does not exist'],
    [
      'could not serialize access due to\n  concurrent update',
      'could not serialize access due to concurrent update',
    ],
  ])('%s', (message, masked) => {
    expect(maskDatabaseMessage(message)).toBe(masked);
  });

  it('bounds the length', () => {
    expect(maskDatabaseMessage('x'.repeat(500))).toHaveLength(301);
  });
});
