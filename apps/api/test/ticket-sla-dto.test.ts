import { ticketSummarySchema } from '@pulsedesk/shared';
import { describe, expect, it } from 'vitest';
import type { TicketSummaryRow } from '../src/modules/tickets/tickets.repository.ts';
import { toSummary } from '../src/modules/tickets/tickets.service.ts';

const MINUTE = 60_000;
const CREATED = new Date('2026-11-01T08:00:00.000Z');
const at = (minutes: number) => new Date(CREATED.getTime() + minutes * MINUTE);

/** A summary row as Prisma returns it: `slaPausedMs` is a real bigint. */
function row(overrides: Partial<TicketSummaryRow> = {}): TicketSummaryRow {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    number: 7,
    subject: 'Waiting on the customer',
    status: 'PENDING',
    priority: 'NORMAL',
    channel: 'EMAIL',
    firstResponseDueAt: at(60),
    resolutionDueAt: at(480),
    firstRespondedAt: at(10),
    solvedAt: null,
    closedAt: null,
    firstResponseBreachedAt: null,
    resolutionBreachedAt: null,
    slaPausedAt: at(120),
    slaPausedMs: 5_400_000n, // 90 minutes of finished pauses
    createdAt: CREATED,
    updatedAt: at(120),
    customer: { id: '00000000-0000-4000-8000-000000000002', name: 'Ada', email: 'ada@example.com' },
    assignee: null,
    team: null,
    tags: [],
    ...overrides,
  };
}

describe('ticket responses: the resolution pause', () => {
  it('report a paused resolution with its pause start, and serialize without any bigint', () => {
    const summary = toSummary(row(), at(10_000));
    expect(summary.sla).toEqual({ status: 'paused', firstResponse: 'met', resolution: 'paused' });
    expect(summary.slaPausedAt).toBe(at(120).toISOString());
    // The pause total stays on the server; JSON.stringify would throw on a bigint.
    const json = JSON.stringify(summary);
    expect(json).not.toContain('slaPausedMs');
    expect(json).not.toContain('5400000');
    expect(ticketSummarySchema.parse(JSON.parse(json))).toMatchObject({
      slaPausedAt: at(120).toISOString(),
    });
  });

  it('use the stored pause total for the at-risk window once the ticket runs again', () => {
    // Resumed: the due date already includes 90 min of pauses (480 + 90 = 570).
    const resumed = row({ status: 'OPEN', slaPausedAt: null, resolutionDueAt: at(570) });
    // 25 % of the 480 min target is 120 min: at risk from 450 on, on track at 449.
    expect(toSummary(resumed, at(449)).sla.resolution).toBe('on_track');
    expect(toSummary(resumed, at(450)).sla.resolution).toBe('at_risk');
    expect(toSummary(resumed, at(450)).slaPausedAt).toBeNull();
  });

  it('report running tickets exactly as before', () => {
    const open = row({ status: 'OPEN', slaPausedAt: null, slaPausedMs: 0n });
    expect(toSummary(open, at(100)).sla).toEqual({
      status: 'on_track',
      firstResponse: 'met',
      resolution: 'on_track',
    });
  });
});
