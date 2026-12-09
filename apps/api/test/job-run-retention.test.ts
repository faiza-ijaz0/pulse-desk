import { describe, expect, it, vi } from 'vitest';
import { createJobRunRetention } from '../src/lib/jobs/job-run-retention.ts';

// The durable scheduler's history retention: bounded batches, a stop check before each, and
// nothing but JobRun pruning (the repository's prune never deletes running or current runs;
// see test/integration/job-repository.int.test.ts).

describe('job run retention', () => {
  it('prunes in batches until a short one, passing the retention period through', async () => {
    const prune = vi
      .fn()
      .mockResolvedValueOnce(1000)
      .mockResolvedValueOnce(1000)
      .mockResolvedValueOnce(3);
    const report = await createJobRunRetention({ store: { prune }, retentionDays: 14 }).run({
      shouldStop: () => false,
    });
    expect(prune).toHaveBeenCalledWith({ retentionDays: 14, batchSize: 1000 });
    expect(report).toEqual({
      fields: { deleted: 2003, batches: 3, truncated: false, stopped: false },
      notable: true,
    });
  });

  it('stops at its batch limit, and before any batch once asked to stop', async () => {
    const prune = vi.fn(() => Promise.resolve(10));
    const retention = createJobRunRetention({
      store: { prune },
      retentionDays: 14,
      batchSize: 10,
      maxBatches: 3,
    });
    expect((await retention.run({ shouldStop: () => false })).fields).toMatchObject({
      batches: 3,
      truncated: true,
    });
    prune.mockClear();
    expect((await retention.run({ shouldStop: () => true })).fields).toMatchObject({
      deleted: 0,
      batches: 0,
      stopped: true,
    });
    expect(prune).not.toHaveBeenCalled();
  });

  it('is quiet when there was nothing to delete', async () => {
    const report = await createJobRunRetention({
      store: { prune: () => Promise.resolve(0) },
      retentionDays: 14,
    }).run({ shouldStop: () => false });
    expect(report.notable).toBe(false);
  });
});
