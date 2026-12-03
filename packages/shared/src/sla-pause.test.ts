import { describe, expect, it } from 'vitest';
import { evaluateSla, isResolutionPaused, type SlaTicketState } from './sla.ts';
import {
  endPause,
  resolutionClockAt,
  resolutionDueAtForTarget,
  slaPauseChangesForStatus,
  type SlaPauseState,
} from './sla-pause.ts';

const MINUTE = 60_000;
const CREATED = new Date('2026-11-01T08:00:00.000Z');
/** `minutes` after creation. */
const at = (minutes: number) => new Date(CREATED.getTime() + minutes * MINUTE);
const plusMs = (date: Date, ms: number) => new Date(date.getTime() + ms);

/** Created at t0; first response due at 60 min, resolution at 480 min (8 h). */
function ticket(overrides: Partial<SlaTicketState> = {}): SlaTicketState {
  return {
    status: 'OPEN',
    createdAt: CREATED,
    firstResponseDueAt: at(60),
    resolutionDueAt: at(480),
    firstRespondedAt: at(10),
    solvedAt: null,
    closedAt: null,
    firstResponseBreachedAt: null,
    resolutionBreachedAt: null,
    slaPausedAt: null,
    slaPausedMs: 0,
    ...overrides,
  };
}

/** Applies a status change with its pause bookkeeping, as the API will. */
function move(state: SlaTicketState, to: SlaTicketState['status'], now: Date): SlaTicketState {
  const changes = slaPauseChangesForStatus(state, to, now);
  return {
    ...state,
    ...changes,
    status: to,
    ...(to === 'SOLVED' && { solvedAt: now }),
  };
}

/* ─── evaluateSla while paused ──────────────────────────────────────────────── */

describe('evaluateSla — the resolution clock while PENDING', () => {
  const paused = ticket({ status: 'PENDING', slaPausedAt: at(120) });

  it('reads as paused however much time passes, even far beyond the stored due date', () => {
    for (const now of [at(121), at(479), at(480), at(481), at(10_000)]) {
      expect(evaluateSla(paused, now).resolution, now.toISOString()).toBe('paused');
    }
  });

  it('makes the overall status paused when nothing else runs', () => {
    expect(evaluateSla(paused, at(10_000))).toEqual({
      status: 'paused',
      firstResponse: 'met',
      resolution: 'paused',
    });
    expect(
      evaluateSla({ ...paused, firstResponseDueAt: null, firstRespondedAt: null }, at(200)).status,
    ).toBe('paused');
  });

  it('never pauses first response: an owed first reply runs and breaches on time', () => {
    const owed = { ...paused, firstRespondedAt: null };
    expect(evaluateSla(owed, at(30))).toEqual({
      status: 'on_track',
      firstResponse: 'on_track',
      resolution: 'paused',
    });
    expect(evaluateSla(owed, at(50)).status).toBe('at_risk');
    expect(evaluateSla(owed, at(61))).toEqual({
      status: 'first_response_breached',
      firstResponse: 'breached',
      resolution: 'paused',
    });
  });

  it('is only a PENDING pause: other statuses, or PENDING without a recorded start, run as before', () => {
    expect(evaluateSla(ticket({ status: 'PENDING' }), at(481)).resolution).toBe('breached');
    // ON_HOLD never pauses (a stray pause start, which the database refuses, is ignored).
    expect(
      evaluateSla(ticket({ status: 'ON_HOLD', slaPausedAt: at(120) }), at(481)).resolution,
    ).toBe('breached');
    expect(isResolutionPaused(ticket({ status: 'ON_HOLD', slaPausedAt: at(120) }))).toBe(false);
    expect(isResolutionPaused(paused)).toBe(true);
  });

  it('keeps a target that was already overdue when the pause began breached', () => {
    // At exactly the due instant the target is still met, so a pause starting then is a pause.
    expect(
      evaluateSla(ticket({ status: 'PENDING', slaPausedAt: at(480) }), at(600)).resolution,
    ).toBe('paused');
    const late = ticket({ status: 'PENDING', slaPausedAt: plusMs(at(480), 1) });
    expect(evaluateSla(late, at(600)).resolution).toBe('breached');
    expect(evaluateSla(late, at(600)).status).toBe('resolution_breached');
  });

  it('never unbreaches a recorded breach', () => {
    const recorded = ticket({
      status: 'PENDING',
      slaPausedAt: at(120),
      resolutionBreachedAt: at(100),
    });
    expect(evaluateSla(recorded, at(130)).resolution).toBe('breached');
  });
});

describe('evaluateSla — at-risk windows exclude paused time', () => {
  // Three hours of finished pauses pushed the due date from 480 to 660 minutes.
  const resumed = ticket({ resolutionDueAt: at(660), slaPausedMs: 180 * MINUTE });

  it('measures at risk against the 8-hour target, not the 11-hour span', () => {
    // 25 % of 480 min is 120 min: at risk from 120 min before the due date.
    expect(evaluateSla(resumed, at(660 - 121)).resolution).toBe('on_track');
    expect(evaluateSla(resumed, at(660 - 120)).resolution).toBe('at_risk');
    // With the inflated window (660 min, 25 % = 165 min) 150 min left would read at risk.
    expect(evaluateSla(resumed, at(660 - 150)).resolution).toBe('on_track');
  });

  it('keeps the exact due-instant rule after a pause', () => {
    expect(evaluateSla(resumed, at(660)).resolution).toBe('at_risk');
    expect(evaluateSla(resumed, plusMs(at(660), 1)).resolution).toBe('breached');
  });
});

describe('evaluateSla — statuses other than PENDING are unchanged', () => {
  it.each([
    ['OPEN', 'on_track'],
    ['ON_HOLD', 'on_track'],
  ] as const)('%s keeps running', (status, expected) => {
    expect(evaluateSla(ticket({ status, slaPausedMs: 60 * MINUTE }), at(100)).resolution).toBe(
      expected,
    );
  });

  it('solved and closed tickets stop at their solve, whatever pauses they had', () => {
    const solved = ticket({ status: 'SOLVED', solvedAt: at(480), slaPausedMs: 60 * MINUTE });
    expect(evaluateSla(solved, at(9_000)).resolution).toBe('met');
    expect(evaluateSla({ ...solved, solvedAt: plusMs(at(480), 1) }, at(9_000)).resolution).toBe(
      'breached',
    );
    const closed = ticket({ status: 'CLOSED', solvedAt: at(300), closedAt: at(5_000) });
    expect(evaluateSla(closed, at(9_000)).resolution).toBe('met');
  });
});

/* ─── Pause and resume ──────────────────────────────────────────────────────── */

describe('slaPauseChangesForStatus', () => {
  const pauseState = (overrides: Partial<SlaPauseState> = {}): SlaPauseState => ({
    status: 'OPEN',
    resolutionDueAt: at(480),
    resolutionBreachedAt: null,
    slaPausedAt: null,
    slaPausedMs: 0,
    ...overrides,
  });

  it('starts a pause on entering PENDING, from OPEN or ON_HOLD', () => {
    expect(slaPauseChangesForStatus(pauseState(), 'PENDING', at(120))).toEqual({
      slaPausedAt: at(120),
    });
    expect(slaPauseChangesForStatus(pauseState({ status: 'ON_HOLD' }), 'PENDING', at(120))).toEqual(
      { slaPausedAt: at(120) },
    );
  });

  it('leaves the pause alone for any change not into or out of PENDING', () => {
    const pending = pauseState({ status: 'PENDING', slaPausedAt: at(120) });
    expect(slaPauseChangesForStatus(pending, 'PENDING', at(200))).toEqual({});
    expect(slaPauseChangesForStatus(pauseState(), 'ON_HOLD', at(200))).toEqual({});
    expect(slaPauseChangesForStatus(pauseState({ status: 'ON_HOLD' }), 'OPEN', at(200))).toEqual(
      {},
    );
    expect(slaPauseChangesForStatus(pauseState(), 'SOLVED', at(200))).toEqual({});
  });

  it.each(['OPEN', 'ON_HOLD', 'SOLVED'] as const)(
    'ends the pause on leaving PENDING for %s and pushes the due date out by it',
    (to) => {
      const pending = pauseState({
        status: 'PENDING',
        slaPausedAt: at(120),
        slaPausedMs: 30 * MINUTE,
      });
      expect(slaPauseChangesForStatus(pending, to, at(300))).toEqual({
        slaPausedAt: null,
        slaPausedMs: 30 * MINUTE + 180 * MINUTE,
        resolutionDueAt: at(480 + 180),
      });
    },
  );

  it('pushes out a due date the pause began exactly on (that instant is still met)', () => {
    const atDue = pauseState({ status: 'PENDING', slaPausedAt: at(480) });
    expect(slaPauseChangesForStatus(atDue, 'OPEN', at(500)).resolutionDueAt).toEqual(at(500));
  });

  it('never moves a due date that was already missed or breached, but still counts the pause', () => {
    const missed = pauseState({ status: 'PENDING', slaPausedAt: plusMs(at(480), 1) });
    expect(slaPauseChangesForStatus(missed, 'OPEN', at(600))).toEqual({
      slaPausedAt: null,
      slaPausedMs: 120 * MINUTE - 1,
    });
    const breached = pauseState({
      status: 'PENDING',
      slaPausedAt: at(120),
      resolutionBreachedAt: at(100),
    });
    expect(slaPauseChangesForStatus(breached, 'OPEN', at(300))).not.toHaveProperty(
      'resolutionDueAt',
    );
  });

  it('only keeps the books for a ticket with no resolution target', () => {
    const noTarget = pauseState({ status: 'PENDING', slaPausedAt: at(120), resolutionDueAt: null });
    expect(slaPauseChangesForStatus(noTarget, 'OPEN', at(180))).toEqual({
      slaPausedAt: null,
      slaPausedMs: 60 * MINUTE,
    });
  });

  it('does nothing for a PENDING ticket with no recorded pause start', () => {
    expect(slaPauseChangesForStatus(pauseState({ status: 'PENDING' }), 'OPEN', at(300))).toEqual(
      {},
    );
  });

  it('never shortens the due date if the clock went backwards', () => {
    const pending = pauseState({ status: 'PENDING', slaPausedAt: at(300) });
    expect(slaPauseChangesForStatus(pending, 'OPEN', at(200))).toEqual({
      slaPausedAt: null,
      slaPausedMs: 0,
      resolutionDueAt: at(480),
    });
  });
});

describe('pause and resume, end to end on one ticket', () => {
  it('preserves the remaining time across repeated pauses', () => {
    let state = ticket(); // 480 min target; 2 h used before the first pause
    state = move(state, 'PENDING', at(120));
    expect(evaluateSla(state, at(5_000)).resolution).toBe('paused');
    state = move(state, 'OPEN', at(300)); // paused 3 h
    expect(state).toMatchObject({
      slaPausedAt: null,
      slaPausedMs: 180 * MINUTE,
      resolutionDueAt: at(660),
    });

    state = move(state, 'PENDING', at(400)); // second pause; 220 min of active time used so far
    state = move(state, 'ON_HOLD', at(460)); // paused 1 h more (ON_HOLD itself runs)
    expect(state).toMatchObject({ slaPausedMs: 240 * MINUTE, resolutionDueAt: at(720) });
    // Active time used: 120 (before the first pause) + 100 (300→400) = 220 min of 480,
    // so 260 min are left when the second pause ends at 460: due at 720.
    expect(state.resolutionDueAt?.getTime()).toBe(at(460).getTime() + 260 * MINUTE);
    expect(evaluateSla(state, at(720)).resolution).toBe('at_risk');
    expect(evaluateSla(state, plusMs(at(720), 1)).resolution).toBe('breached');
  });

  it('PENDING → SOLVED is met when the pause began in time, however long it lasted', () => {
    const solved = move(move(ticket(), 'PENDING', at(470)), 'SOLVED', at(5_000));
    expect(evaluateSla(solved, at(6_000))).toMatchObject({ resolution: 'met', status: 'met' });
  });

  it('PENDING → SOLVED stays breached when the ticket was already overdue at the pause', () => {
    const solved = move(move(ticket(), 'PENDING', at(490)), 'SOLVED', at(500));
    expect(evaluateSla(solved, at(600)).resolution).toBe('breached');
  });

  it('a ticket paused exactly at its due instant can still be solved in time on resume', () => {
    const solved = move(move(ticket(), 'PENDING', at(480)), 'SOLVED', at(900));
    expect(evaluateSla(solved, at(901)).resolution).toBe('met');
  });
});

/* ─── Priority changes ──────────────────────────────────────────────────────── */

describe('priority changes and paused time', () => {
  it('before any pause, the target counts from creation', () => {
    expect(resolutionDueAtForTarget(CREATED, 240, ticket())).toEqual(at(240));
  });

  it('after pauses, finished paused time is added', () => {
    expect(resolutionDueAtForTarget(CREATED, 240, ticket({ slaPausedMs: 90 * MINUTE }))).toEqual(
      at(330),
    );
  });

  it('during a pause, the active time already used counts against the new target', () => {
    // 2 h used (paused at 120); priority changes to a 4 h target while paused.
    let state = move(ticket(), 'PENDING', at(120));
    state = { ...state, resolutionDueAt: resolutionDueAtForTarget(CREATED, 240, state) };
    expect(state.resolutionDueAt).toEqual(at(240)); // the current pause isn't in it yet…
    expect(evaluateSla(state, at(200)).resolution).toBe('paused');
    state = move(state, 'OPEN', at(300)); // …it's added on resume (3 h)
    expect(state.resolutionDueAt).toEqual(at(420));
    // 4 h target − 2 h used = 2 h left at resume.
    expect(state.resolutionDueAt?.getTime()).toBe(at(300).getTime() + 120 * MINUTE);
  });

  it('during a pause, a new target shorter than the time already used is breached', () => {
    let state = move(ticket(), 'PENDING', at(120));
    state = { ...state, resolutionDueAt: resolutionDueAtForTarget(CREATED, 60, state) };
    expect(evaluateSla(state, at(130)).resolution).toBe('breached');
    state = move(state, 'OPEN', at(300));
    expect(state.resolutionDueAt).toEqual(at(60)); // missed before the pause: never moved
  });

  it('judges whether a due date was reached at the pause start while paused', () => {
    const paused = ticket({ status: 'PENDING', slaPausedAt: at(120) });
    expect(resolutionClockAt(paused, at(9_000))).toEqual(at(120));
    expect(resolutionClockAt(ticket({ status: 'OPEN' }), at(9_000))).toEqual(at(9_000));
    expect(
      resolutionClockAt(ticket({ status: 'ON_HOLD', slaPausedAt: at(120) }), at(9_000)),
    ).toEqual(at(9_000));
  });
});

describe('endPause — one timestamp, possibly from another instance’s clock (M9)', () => {
  const paused = ticket({ status: 'PENDING', slaPausedAt: at(100), slaPausedMs: 5_000 });

  it('credits exactly now − pausedAt and moves the due date by the same amount', () => {
    expect(endPause(paused, at(100), plusMs(at(100), 60_000))).toEqual({
      slaPausedAt: null,
      slaPausedMs: 65_000,
      resolutionDueAt: plusMs(at(480), 60_000),
    });
  });

  // Pause stamped by clock A at true T, ended by clock B (offset +7 s) at true T + 60 s:
  // the credit is the true pause plus (δB − δA), not the true pause.
  it('carries a positive clock offset into the credit exactly', () => {
    const changes = endPause(paused, at(100), plusMs(at(100), 60_000 + 7_000));
    expect(changes.slaPausedMs).toBe(5_000 + 67_000);
    expect(changes.resolutionDueAt).toEqual(plusMs(at(480), 67_000));
  });

  // Clock B 30 s behind, true pause 10 s: B's now is before the stamp, so the credit clamps to 0.
  it('clamps a negative apparent pause to zero and leaves the due date where it was', () => {
    const changes = endPause(paused, at(100), plusMs(at(100), 10_000 - 30_000));
    expect(changes).toEqual({ slaPausedAt: null, slaPausedMs: 5_000, resolutionDueAt: at(480) });
  });

  it('is what leaving PENDING applies', () => {
    const now = at(160);
    expect(slaPauseChangesForStatus(paused, 'OPEN', now)).toEqual(endPause(paused, at(100), now));
  });
});
