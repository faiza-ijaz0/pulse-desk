import { dbContext, runWithDbContext } from '@pulsedesk/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabaseTimeSource } from '../../src/lib/db-time.ts';
import { type AppDatabase, createAppTestDb } from './helpers.ts';

// lib/db-time.ts against real PostgreSQL: the sweeps' "now" is an absolute instant, whatever
// the session's TimeZone.

let appDb: AppDatabase;
// The sweeps read database time during discovery, so these reads run in that operation.
const inSweep = <T>(work: () => Promise<T>) =>
  runWithDbContext(dbContext.system('sla-sweep-discovery'), work);

beforeAll(() => {
  appDb = createAppTestDb();
});

afterAll(async () => {
  await appDb.$disconnect();
});

describe('database time source', () => {
  it('returns the database statement time as an absolute instant', async () => {
    const before = Date.now();
    const now = await inSweep(() => createDatabaseTimeSource(appDb).now());
    const after = Date.now();
    // The test database runs on this machine, so its clock agrees with ours to well within 5 s.
    expect(now.getTime()).toBeGreaterThan(before - 5_000);
    expect(now.getTime()).toBeLessThan(after + 5_000);
  });

  it('gives the same instant under a far-from-UTC session time zone', async () => {
    const [utc, shifted] = await inSweep(() =>
      appDb.$transaction(async (tx) => {
        const reference = await createDatabaseTimeSource(tx).now();
        await tx.$queryRaw`SELECT set_config('TimeZone', 'Pacific/Kiritimati', true)`;
        const zones = await tx.$queryRaw<
          { zone: string }[]
        >`SELECT current_setting('TimeZone') AS "zone"`;
        expect(zones[0]?.zone).toBe('Pacific/Kiritimati');
        return [reference, await createDatabaseTimeSource(tx).now()] as const;
      }),
    );
    // Same transaction, moments apart: a 14-hour zone offset would show up here.
    expect(Math.abs(shifted.getTime() - utc.getTime())).toBeLessThan(5_000);
  });
});
