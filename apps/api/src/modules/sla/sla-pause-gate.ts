/**
 * The resolution SLA pause gate (M9): whether pausing (M8) is in effect. Pure rules, no
 * database; the repository and service apply them under the gate's locks. Design and
 * limitations: docs/architecture/data-model.md ("SLA pause gate").
 *
 * Invariants (I1 is the database's "Ticket_sla_pause_check"; I2–I4 are kept here):
 * - I1: a pause start ("slaPausedAt") only on a PENDING ticket; the pause total is never negative.
 * - I2: gate DORMANT ⇒ no ticket carries a pause start.
 * - I3: gate ACTIVE ⇒ every PENDING ticket carries a pause start.
 * - I4: exactly one gate row, on contract version 1 (CHECK constraints on "SlaPauseGate").
 *
 * Nothing here repairs a broken invariant: a refusal names it and changes nothing.
 */

import { AppError } from '../../http/errors.ts';

/** The only gate contract this code understands ("SlaPauseGate_contract_version_check"). */
export const SLA_PAUSE_CONTRACT_VERSION = 1;

export type SlaPauseGateState = 'DORMANT' | 'ACTIVE';

export type SlaPauseGate = { state: SlaPauseGateState; contractVersion: number };

/** What the gate's checks read: the gate row (null if missing) and two ticket counts. */
export type SlaPauseFacts = {
  gate: SlaPauseGate | null;
  /** Tickets with a pause start ("slaPausedAt" IS NOT NULL). */
  pausedTickets: number;
  /** PENDING tickets without a pause start. */
  unstampedPendingTickets: number;
};

export type SlaPauseViolation =
  | 'gate_missing'
  | 'contract_mismatch'
  | 'dormant_with_pause_starts'
  | 'active_with_unstamped_pending';

/** Every invariant the facts break, in a fixed order; empty when all hold. */
export function slaPauseViolations(facts: SlaPauseFacts): SlaPauseViolation[] {
  const { gate } = facts;
  if (gate === null) return ['gate_missing'];
  const violations: SlaPauseViolation[] = [];
  if (gate.contractVersion !== SLA_PAUSE_CONTRACT_VERSION) violations.push('contract_mismatch');
  if (gate.state === 'DORMANT' && facts.pausedTickets > 0) {
    violations.push('dormant_with_pause_starts');
  }
  if (gate.state === 'ACTIVE' && facts.unstampedPendingTickets > 0) {
    violations.push('active_with_unstamped_pending');
  }
  return violations;
}

export type GateDecision =
  | { kind: 'proceed' }
  | { kind: 'noop'; reason: 'already_active' | 'already_dormant' }
  | { kind: 'refused'; violations: SlaPauseViolation[] };

/**
 * Activation: from a consistent DORMANT gate only. Already ACTIVE and consistent is a no-op
 * (so a retry, or an action left configured across restarts, is safe). Anything inconsistent
 * is refused: an ACTIVE gate with unstamped PENDING tickets lost their waiting time, and a
 * DORMANT gate with pause starts holds starts of unknown origin; neither is guessed at.
 */
export function decideActivation(facts: SlaPauseFacts): GateDecision {
  const violations = slaPauseViolations(facts);
  if (violations.length > 0) return { kind: 'refused', violations };
  return facts.gate?.state === 'ACTIVE'
    ? { kind: 'noop', reason: 'already_active' }
    : { kind: 'proceed' };
}

/**
 * Deactivation: from an ACTIVE gate, even one with unstamped PENDING tickets (they simply have
 * no pause to end; nothing is invented for them). A consistent DORMANT gate is a no-op. A
 * missing gate, another contract, or a DORMANT gate with pause starts is refused.
 */
export function decideDeactivation(facts: SlaPauseFacts): GateDecision {
  const violations = slaPauseViolations(facts).filter((v) => v !== 'active_with_unstamped_pending');
  if (violations.length > 0) return { kind: 'refused', violations };
  return facts.gate?.state === 'DORMANT'
    ? { kind: 'noop', reason: 'already_dormant' }
    : { kind: 'proceed' };
}

/**
 * Thrown by a ticket write that finds a gate it can't work with (missing, or another
 * contract): status changes are refused (503) rather than written under rules this code
 * doesn't know.
 */
export class SlaPauseGateUnavailableError extends AppError {
  constructor(readonly violation: 'gate_missing' | 'contract_mismatch') {
    super({
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      title: 'Service temporarily unavailable',
      detail:
        'Ticket status changes are unavailable while PulseDesk is being updated. Try again shortly.',
    });
  }
}

/** Thrown when a locked ticket contradicts the gate (I2): a bug or an out-of-band write. */
export class SlaPauseInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlaPauseInvariantError';
  }
}

/**
 * Whether a ticket write may apply pause bookkeeping, checked against the gate it read after
 * locking the ticket row. Throws when the gate is unusable or the ticket breaks I2.
 */
export function pausingInEffect(
  gate: SlaPauseGate | null,
  ticket: { slaPausedAt: Date | null },
): boolean {
  if (gate === null) throw new SlaPauseGateUnavailableError('gate_missing');
  if (gate.contractVersion !== SLA_PAUSE_CONTRACT_VERSION) {
    throw new SlaPauseGateUnavailableError('contract_mismatch');
  }
  if (gate.state === 'DORMANT' && ticket.slaPausedAt !== null) {
    throw new SlaPauseInvariantError(
      'A ticket carries a pause start while the SLA pause gate is DORMANT',
    );
  }
  return gate.state === 'ACTIVE';
}
