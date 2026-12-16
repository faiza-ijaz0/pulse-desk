import { describe, expect, it } from 'vitest';
import { Prisma } from './generated/prisma/client.ts';
import { characteristicStatements, prismaOptions } from './transaction-options.ts';

describe('characteristicStatements', () => {
  it('is empty without characteristics', () => {
    expect(characteristicStatements()).toEqual([]);
    expect(characteristicStatements({ readOnly: false, maxWait: 5, timeout: 9 })).toEqual([]);
  });

  it('puts READ ONLY first, then the SET LOCAL timeouts in a fixed order', () => {
    expect(
      characteristicStatements({
        idleInTransactionSessionTimeoutMs: 5_000,
        statementTimeoutMs: 150,
        lockTimeoutMs: 250,
        readOnly: true,
      }),
    ).toEqual([
      'SET TRANSACTION READ ONLY',
      "SET LOCAL lock_timeout = '250ms'",
      "SET LOCAL statement_timeout = '150ms'",
      "SET LOCAL idle_in_transaction_session_timeout = '5000ms'",
    ]);
  });

  it.each([
    ['zero', { lockTimeoutMs: 0 }],
    ['negative', { statementTimeoutMs: -1 }],
    ['fractional', { statementTimeoutMs: 1.5 }],
    ['too large', { lockTimeoutMs: 2_147_483_648 }],
    ['not a number', { idleInTransactionSessionTimeoutMs: '1s' as unknown as number }],
    ['NaN', { lockTimeoutMs: Number.NaN }],
  ])('refuses a %s timeout (it becomes SQL text)', (_label, options) => {
    expect(() => characteristicStatements(options)).toThrow(RangeError);
  });

  it('refuses a non-boolean readOnly', () => {
    expect(() => characteristicStatements({ readOnly: 'yes' as unknown as boolean })).toThrow(
      TypeError,
    );
  });
});

describe('prismaOptions', () => {
  it('passes only what Prisma takes', () => {
    expect(
      prismaOptions({
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        maxWait: 2_000,
        timeout: 10_000,
        readOnly: true,
        statementTimeoutMs: 100,
      }),
    ).toEqual({ isolationLevel: 'RepeatableRead', maxWait: 2_000, timeout: 10_000 });
    expect(prismaOptions()).toEqual({});
  });
});
