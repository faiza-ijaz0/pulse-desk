import { Prisma } from '@pulsedesk/db';
import { describe, expect, it } from 'vitest';
import { isRetryableTransactionError, withTransactionRetry } from './transactions.ts';

function known(code: string, meta?: Record<string, unknown>) {
  return new Prisma.PrismaClientKnownRequestError('test', {
    code,
    clientVersion: 'test',
    ...(meta && { meta }),
  });
}

/**
 * A raw query (`$queryRaw` row lock) the database aborted with `sqlState`, shaped as Prisma
 * Client reports it with @prisma/adapter-pg (packages/db/src/errors.test.ts checks this shape
 * against the real client).
 */
function rawQueryFailure(sqlState: string) {
  return known('P2010', {
    driverAdapterError: { name: 'DriverAdapterError', cause: { originalCode: sqlState } },
  });
}

/** A transaction that fails with each error in turn, then succeeds; counts its attempts. */
function failingThenOk(...errors: (Error | undefined)[]) {
  let attempts = 0;
  const run = () => {
    attempts++;
    const error = errors[attempts - 1];
    return error === undefined ? Promise.resolve('ok') : Promise.reject(error);
  };
  return { run, attempts: () => attempts };
}

describe('withTransactionRetry', () => {
  it.each([
    ['a deadlock in a raw row-lock query (P2010 / 40P01)', rawQueryFailure('40P01')],
    ['a serialization failure in a raw query (P2010 / 40001)', rawQueryFailure('40001')],
    ['a deadlock in a model query (P2034)', known('P2034')],
    ['a foreign key whose row was deleted concurrently (P2003)', known('P2003')],
  ])('re-runs the transaction after %s', async (_label, error) => {
    const tx = failingThenOk(error);
    await expect(withTransactionRetry(tx.run)).resolves.toBe('ok');
    expect(tx.attempts()).toBe(2);
  });

  it('re-runs up to three attempts in all, then rethrows the last conflict unchanged', async () => {
    const third = rawQueryFailure('40P01');
    const tx = failingThenOk(rawQueryFailure('40P01'), known('P2034'), third, undefined);
    await expect(withTransactionRetry(tx.run)).rejects.toBe(third);
    expect(tx.attempts()).toBe(3);
  });

  it.each([
    ['a unique violation in a raw query (P2010 / 23505)', rawQueryFailure('23505')],
    ['a foreign key violation in a raw query (P2010 / 23503)', rawQueryFailure('23503')],
    ['a missing table in a raw query (P2010 / 42P01)', rawQueryFailure('42P01')],
    ['a raw query failure without a SQLSTATE (P2010)', known('P2010')],
    ['a unique violation (P2002)', known('P2002')],
    ['an error that is not from Prisma', new Error('boom')],
  ])('never re-runs %s: it is rethrown after one attempt', async (_label, error) => {
    const tx = failingThenOk(error);
    await expect(withTransactionRetry(tx.run)).rejects.toBe(error);
    expect(tx.attempts()).toBe(1);
  });

  it('classifies only deadlocks and serialization failures among raw query failures', () => {
    expect(isRetryableTransactionError(rawQueryFailure('40P01'))).toBe(true);
    expect(isRetryableTransactionError(rawQueryFailure('40001'))).toBe(true);
    for (const sqlState of ['40002', '40003', '55P03', '57014', '23505', 'XX000']) {
      expect(isRetryableTransactionError(rawQueryFailure(sqlState))).toBe(false);
    }
  });
});
