import { describe, expect, it } from 'vitest';
import { databaseUnavailableCode, postgresErrorCode, prismaErrorCode } from './errors.ts';
import { Prisma, PrismaClient } from './generated/prisma/client.ts';

function known(code: string, meta?: Record<string, unknown>) {
  return new Prisma.PrismaClientKnownRequestError('test', {
    code,
    clientVersion: 'test',
    ...(meta && { meta }),
  });
}

/**
 * The error @prisma/adapter-pg throws for a PostgreSQL error (its `convertDriverError`):
 * the SQLSTATE as `originalCode`, plus a kind (40001 / 40P01 → TransactionWriteConflict).
 */
function adapterError(sqlState: string, message: string) {
  const kind =
    sqlState === '40001' || sqlState === '40P01'
      ? { kind: 'TransactionWriteConflict' }
      : { kind: 'postgres', code: sqlState, severity: 'ERROR', message };
  return Object.assign(new Error(message), {
    name: 'DriverAdapterError',
    cause: { originalCode: sqlState, originalMessage: message, ...kind },
  });
}

/** A Prisma Client whose every query fails as the pg adapter would for `sqlState`. No database. */
function clientFailingWith(sqlState: string, message: string) {
  const fail = () => Promise.reject(adapterError(sqlState, message));
  const adapter = {
    provider: 'postgres' as const,
    adapterName: 'fake-for-test',
    queryRaw: fail,
    executeRaw: fail,
    executeScript: fail,
    startTransaction: fail,
    getConnectionInfo: () => ({ supportsRelationJoins: true }),
    dispose: () => Promise.resolve(),
  };
  const factory = {
    provider: 'postgres',
    adapterName: 'fake-for-test',
    connect: () => Promise.resolve(adapter),
  };
  // A minimal stand-in for @prisma/adapter-pg's factory: only what the client calls here.
  return new PrismaClient({ adapter: factory } as unknown as ConstructorParameters<
    typeof PrismaClient
  >[0]);
}

async function rawQueryError(sqlState: string, message: string): Promise<unknown> {
  const db = clientFailingWith(sqlState, message);
  try {
    await db.$queryRaw`SELECT 1 FOR KEY SHARE`;
    throw new Error('expected the raw query to fail');
  } catch (error) {
    return error;
  } finally {
    await db.$disconnect();
  }
}

describe('PostgreSQL error code behind a raw query failure (P2010)', () => {
  // Through the real Prisma Client: if an upgrade changes where the SQLSTATE travels, this
  // fails instead of transaction retries silently stopping (apps/api/src/lib/transactions.ts).
  it.each([
    ['40P01', 'deadlock detected'],
    ['40001', 'could not serialize access due to concurrent update'],
    ['23505', 'duplicate key value violates unique constraint'],
  ])('reports %s from a raw query the database aborted', async (sqlState, message) => {
    const error = await rawQueryError(sqlState, message);
    expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(prismaErrorCode(error)).toBe('P2010');
    expect(postgresErrorCode(error)).toBe(sqlState);
  });

  it('is undefined without an adapter error, or for anything that is not a Prisma error', () => {
    expect(postgresErrorCode(known('P2010'))).toBeUndefined();
    expect(postgresErrorCode(known('P2010', { driverAdapterError: null }))).toBeUndefined();
    expect(postgresErrorCode(known('P2010', { driverAdapterError: {} }))).toBeUndefined();
    expect(
      postgresErrorCode(known('P2010', { driverAdapterError: { cause: { originalCode: 40001 } } })),
    ).toBeUndefined();
    const lookalike = Object.assign(new Error('raw'), {
      code: 'P2010',
      meta: { driverAdapterError: { cause: { originalCode: '40P01' } } },
    });
    expect(postgresErrorCode(lookalike)).toBeUndefined();
    expect(postgresErrorCode(new Error('boom'))).toBeUndefined();
  });
});

describe('database error classification', () => {
  it('flags connection and credential failures as unavailable', () => {
    for (const code of ['P1000', 'P1001', 'P1002', 'P1003', 'P1008', 'P1017', 'P2024']) {
      expect(databaseUnavailableCode(known(code))).toBe(code);
    }
    const init = new Prisma.PrismaClientInitializationError('test', 'test', 'P1001');
    expect(databaseUnavailableCode(init)).toBe('P1001');
  });

  it('flags raw socket failures that Prisma passes through as unavailable', () => {
    // Regression: with host `localhost`, a stopped server surfaced as ECONNREFUSED (not
    // P1001) and the API answered 500 instead of 503.
    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT']) {
      expect(databaseUnavailableCode(known(code))).toBe(code);
    }
  });

  it('ignores socket errors that did not come from Prisma', () => {
    const socketError = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    expect(databaseUnavailableCode(socketError)).toBeUndefined();
  });

  it('does not treat query errors or unknown errors as an outage', () => {
    expect(databaseUnavailableCode(known('P2002'))).toBeUndefined();
    expect(databaseUnavailableCode(new Error('boom'))).toBeUndefined();
    expect(prismaErrorCode(known('P2002'))).toBe('P2002');
    expect(prismaErrorCode(new Error('boom'))).toBeUndefined();
  });
});
