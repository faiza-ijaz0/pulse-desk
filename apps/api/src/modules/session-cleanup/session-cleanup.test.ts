import { describe, expect, it } from 'vitest';
import type { SessionCleanupRepository } from './session-cleanup.repository.ts';
import { createSessionCleanupService, sessionCleanupCutoffs } from './session-cleanup.service.ts';

const NOW = new Date('2026-12-05T12:00:00.000Z');
const DAY = 86_400_000;

describe('sessionCleanupCutoffs', () => {
  it('puts every cutoff at least the retention period in the past', () => {
    const cutoffs = sessionCleanupCutoffs(NOW, { retentionDays: 30, idleTimeoutMinutes: 720 });
    expect(cutoffs.revokedBefore).toEqual(new Date(NOW.getTime() - 30 * DAY));
    expect(cutoffs.expiredBefore).toEqual(new Date(NOW.getTime() - 30 * DAY));
    // Idle-expired means unused for the idle timeout; it is then kept for the retention period.
    expect(cutoffs.lastSeenBefore).toEqual(new Date(NOW.getTime() - 30 * DAY - 720 * 60_000));
  });

  it('refuses a retention period that could reach active sessions', () => {
    for (const retentionDays of [0, -1, 1.5, Number.NaN]) {
      expect(() =>
        sessionCleanupCutoffs(NOW, { retentionDays, idleTimeoutMinutes: 720 }),
      ).toThrow();
    }
  });
});

function fakeRepository(pending: number) {
  const calls: { limit: number }[] = [];
  let left = pending;
  const repository: SessionCleanupRepository = {
    deleteEndedBatch(_cutoffs, limit) {
      calls.push({ limit });
      const n = Math.min(limit, left);
      left -= n;
      return Promise.resolve(n);
    },
  };
  return { repository, calls, left: () => left };
}

function service(repository: SessionCleanupRepository, batchSize = 100, maxBatches = 3) {
  return createSessionCleanupService({
    repository,
    clock: { now: () => NOW },
    retentionDays: 30,
    idleTimeoutMinutes: 720,
    batchSize,
    maxBatches,
  });
}

describe('session cleanup runs', () => {
  it('stops after the first short batch', async () => {
    const fake = fakeRepository(150);
    const result = await service(fake.repository).cleanup({ shouldStop: () => false });
    expect(result).toMatchObject({ deleted: 150, batches: 2, truncated: false, stopped: false });
    expect(fake.calls).toEqual([{ limit: 100 }, { limit: 100 }]);
  });

  it('runs one empty batch when nothing is due', async () => {
    const fake = fakeRepository(0);
    const result = await service(fake.repository).cleanup({ shouldStop: () => false });
    expect(result).toMatchObject({ deleted: 0, batches: 1, truncated: false });
  });

  it('never runs more than the batch limit, leaving the rest for the next run', async () => {
    const fake = fakeRepository(1000);
    const result = await service(fake.repository).cleanup({ shouldStop: () => false });
    expect(result).toMatchObject({ deleted: 300, batches: 3, truncated: true });
    expect(fake.left()).toBe(700);
  });

  it('ends early on shutdown, between batches', async () => {
    const fake = fakeRepository(1000);
    let checks = 0;
    const result = await service(fake.repository).cleanup({ shouldStop: () => ++checks > 1 });
    expect(result).toMatchObject({ deleted: 100, batches: 1, stopped: true, truncated: false });
  });
});
