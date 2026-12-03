import type { TicketStatus } from './tickets.ts';

// Pausing the resolution SLA while a ticket is PENDING (waiting on the customer), as pure
// functions: the API applies them inside the ticket write that changes status or priority,
// under its row lock, and `evaluateSla` reads the result. First response never pauses, and
// ON_HOLD (waiting on someone else) doesn't pause either.
//
// Storage: `slaPausedAt` is when the current pause began (only while PENDING); `slaPausedMs`
// is the total of finished pauses. Leaving PENDING pushes the resolution due date out by the
// pause, so a stored due date always includes every finished pause.

const MINUTE = 60_000;

/** The ticket fields pausing reads. */
export type SlaPauseState = {
  status: TicketStatus;
  resolutionDueAt: Date | null;
  resolutionBreachedAt: Date | null;
  slaPausedAt: Date | null;
  slaPausedMs: number;
};

/** Fields to write with a status change; empty when the pause is unaffected. */
export type SlaPauseChanges = {
  slaPausedAt?: Date | null;
  slaPausedMs?: number;
  resolutionDueAt?: Date;
};

/**
 * What a status change from `ticket.status` to `to` at `now` does to the resolution pause:
 * - entering PENDING starts a pause (even for an overdue or breached ticket: harmless, since
 *   resuming never shifts a target that was already missed);
 * - leaving PENDING (to OPEN, ON_HOLD or SOLVED) ends it: the pause is added to the total, and
 *   the due date moves out by the pause if the target was still running when the pause began
 *   (at the exact due instant it still was: that instant is still met). Leaving straight to
 *   SOLVED ends the pause first, so the solve is met exactly when the pause began in time;
 * - any other change, including PENDING → PENDING, leaves the pause alone.
 */
export function slaPauseChangesForStatus(
  ticket: SlaPauseState,
  to: TicketStatus,
  now: Date,
): SlaPauseChanges {
  if (to === ticket.status) return {};
  if (to === 'PENDING') return { slaPausedAt: now };
  if (ticket.status !== 'PENDING' || ticket.slaPausedAt === null) return {};
  return endPause(ticket, ticket.slaPausedAt, now);
}

/**
 * Ends a pause that began at `pausedAt`, at `now`: the pause is added to the total, the
 * pause start is cleared, and the due date moves out by the pause if the target was still
 * running when the pause began. Used when a ticket leaves PENDING, and by the pause gate's
 * deactivation (M9), which ends every running pause at one shared `now`.
 */
export function endPause(ticket: SlaPauseState, pausedAt: Date, now: Date): SlaPauseChanges {
  // A clock that went backwards (it shouldn't) never shortens the due date.
  const pausedFor = Math.max(0, now.getTime() - pausedAt.getTime());
  const changes: SlaPauseChanges = {
    slaPausedAt: null,
    slaPausedMs: ticket.slaPausedMs + pausedFor,
  };
  const due = ticket.resolutionDueAt;
  if (due !== null && ticket.resolutionBreachedAt === null && pausedAt.getTime() <= due.getTime()) {
    changes.resolutionDueAt = new Date(due.getTime() + pausedFor);
  }
  return changes;
}

/**
 * The moment the resolution clock reads: the pause start while paused (its time is frozen
 * there), otherwise `now`. Rules that ask "has the due date been reached?" (a priority change
 * keeps a reached due date) ask it at this moment.
 */
export function resolutionClockAt(
  ticket: Pick<SlaPauseState, 'status' | 'slaPausedAt'>,
  now: Date,
): Date {
  return ticket.status === 'PENDING' && ticket.slaPausedAt !== null ? ticket.slaPausedAt : now;
}

/**
 * The resolution due date for a target of `resolutionMinutes`, for a priority change: from the
 * ticket's creation, plus every finished pause. A pause still running is not included yet: it
 * is added when the ticket leaves PENDING, exactly as for the due date it replaces, so the
 * active time already used counts against the new target whichever way it lands.
 */
export function resolutionDueAtForTarget(
  createdAt: Date,
  resolutionMinutes: number,
  ticket: Pick<SlaPauseState, 'slaPausedMs'>,
): Date {
  return new Date(createdAt.getTime() + resolutionMinutes * MINUTE + ticket.slaPausedMs);
}
