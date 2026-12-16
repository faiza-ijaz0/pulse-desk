import { dbContext, runWithDbContext } from '@pulsedesk/db';
import { endPause } from '@pulsedesk/shared';
import type { Logger } from '../../lib/logger.ts';
import type { Clock } from '../../lib/clock.ts';
import type { GateRecord, SlaPauseGateRepository } from './sla-pause-gate.repository.ts';
import {
  decideActivation,
  decideDeactivation,
  slaPauseViolations,
  type SlaPauseGateState,
  type SlaPauseViolation,
} from './sla-pause-gate.ts';

export type GateOutcome =
  | { kind: 'activated'; at: Date; stampedTickets: number }
  | { kind: 'deactivated'; at: Date; endedPauses: number; unstampedPendingTickets: number }
  | { kind: 'noop'; reason: 'already_active' | 'already_dormant' }
  | { kind: 'refused'; violations: SlaPauseViolation[] };

export type SlaPauseGateAction = 'none' | 'activate' | 'deactivate';

/**
 * Whether a failed action's change is in the database, settled by reading the gate back:
 * - `not_attempted`: it failed before choosing its instant (lock timeout, refusal check…), so
 *   it wrote nothing that could commit;
 * - `committed` / `not_committed`: the gate row does / does not carry this attempt's state and
 *   its exact instant;
 * - `unknown`: the gate could not be read back (the database is unreachable).
 */
export type CommitStatus = 'not_attempted' | 'committed' | 'not_committed' | 'unknown';

export type StartupResult =
  | { kind: 'skipped' }
  | { kind: 'done'; outcome: GateOutcome }
  | { kind: 'failed'; committed: CommitStatus };

type Attempt = { to: SlaPauseGateState; at: Date };

/** Whether `record` shows exactly `attempt` committed (its state and its own instant). */
function carries(record: GateRecord | null, attempt: Attempt): boolean {
  if (record?.state !== attempt.to) return false;
  const stamp = attempt.to === 'ACTIVE' ? record.activatedAt : record.deactivatedAt;
  return stamp === attempt.at.toISOString();
}

/**
 * Activation and deactivation of the resolution SLA pause (docs/architecture/data-model.md,
 * "SLA pause gate"). Each runs in one transaction under the gate locks: it reads the facts,
 * decides (sla-pause-gate.ts), and either changes everything or nothing. The clock is the same
 * injected application Clock that ticket status writes use (server.ts), never the database's.
 */
export function createSlaPauseGateService({
  repository,
  clock,
  logger,
}: {
  repository: SlaPauseGateRepository;
  clock: Clock;
  logger: Logger;
}) {
  // The instant the last activate()/deactivate() chose, if it got that far: the gate row
  // records it, so a lost COMMIT reply can be settled exactly by reading the gate back.
  let lastAttempt: Attempt | null = null;

  async function activate(): Promise<GateOutcome> {
    lastAttempt = null;
    return repository.withGateLock(async (scope) => {
      const decision = decideActivation(await scope.facts());
      if (decision.kind !== 'proceed') return decision;
      // One instant for every ticket and the gate: read after the locks are held, so no
      // ticket write can land between it and the commit.
      const at = clock.now();
      lastAttempt = { to: 'ACTIVE', at };
      const stampedTickets = await scope.stampPendingTickets(at);
      await scope.setGate('DORMANT', 'ACTIVE', at);
      return { kind: 'activated', at, stampedTickets };
    });
  }

  async function deactivate(): Promise<GateOutcome> {
    lastAttempt = null;
    return repository.withGateLock(async (scope) => {
      const facts = await scope.facts();
      const decision = decideDeactivation(facts);
      if (decision.kind !== 'proceed') return decision;
      // Captured once: every running pause ends at exactly this instant, as does the gate.
      const at = clock.now();
      lastAttempt = { to: 'DORMANT', at };
      const pauses = await scope.runningPauses();
      for (const ticket of pauses) {
        await scope.endPause(ticket, endPause(ticket, ticket.slaPausedAt, at));
      }
      await scope.setGate('ACTIVE', 'DORMANT', at);
      // I2 must hold before this commits; if it doesn't, throwing rolls everything back.
      const after = await scope.facts();
      if (after.pausedTickets !== 0) {
        throw new Error(`Deactivation left ${after.pausedTickets} pause starts behind`);
      }
      return {
        kind: 'deactivated',
        at,
        endedPauses: pauses.length,
        unstampedPendingTickets: facts.unstampedPendingTickets,
      };
    });
  }

  /** After a failed action: did its change commit? Read back, never guessed. */
  async function settle(attempt: Attempt | null): Promise<CommitStatus> {
    if (attempt === null) return 'not_attempted';
    try {
      return carries(await repository.readGateRecord(), attempt) ? 'committed' : 'not_committed';
    } catch (error) {
      logger.warn({ err: error }, 'SLA pause gate could not be read back');
      return 'unknown';
    }
  }

  /** Logs every broken invariant; reports, never repairs. */
  async function checkInvariants(): Promise<SlaPauseViolation[]> {
    const facts = await repository.readFacts();
    const violations = slaPauseViolations(facts);
    if (violations.length > 0) {
      logger.warn(
        {
          violations,
          gate: facts.gate,
          pausedTickets: facts.pausedTickets,
          unstampedPendingTickets: facts.unstampedPendingTickets,
        },
        'SLA pause gate invariants are broken; nothing was repaired (see docs/architecture/data-model.md, "SLA pause gate")',
      );
    }
    return violations;
  }

  /**
   * The configured startup action (SLA_PAUSE_GATE_ACTION), awaited to the end: there is no
   * client-side timer racing it, so when this returns the transaction has committed or rolled
   * back, and nothing of it can land later. Its duration is bounded by the database and Prisma
   * (GateLockOptions). A failure is logged with whether its change committed, settled by reading
   * the gate back; the instance then keeps serving with the gate as it is. Never retried here.
   */
  async function runStartupAction(action: SlaPauseGateAction): Promise<StartupResult> {
    if (action === 'none') return { kind: 'skipped' };
    try {
      const outcome = action === 'activate' ? await activate() : await deactivate();
      const log = outcome.kind === 'refused' ? logger.error.bind(logger) : logger.info.bind(logger);
      log({ action, outcome }, `SLA pause gate ${action}: ${outcome.kind}`);
      return { kind: 'done', outcome };
    } catch (error) {
      const committed = await settle(lastAttempt);
      logger.error(
        { err: error, action, committed, attempt: lastAttempt },
        committed === 'committed'
          ? `SLA pause gate ${action} reported an error, but its change is committed (read back)`
          : committed === 'unknown'
            ? `SLA pause gate ${action} failed and its outcome could not be read back; run it again (idempotent)`
            : `SLA pause gate ${action} failed; nothing was committed (gate unchanged)`,
      );
      return { kind: 'failed', committed };
    }
  }

  /**
   * Every entry point runs as the system operation `sla-pause-gate` (Phase 3, M2.5): the gate
   * locks the Ticket table and stamps or ends pauses across all organizations. Under RLS
   * (M3) these cross-tenant writes need narrowly scoped SECURITY DEFINER functions (D5).
   */
  const asGate = <T>(fn: () => Promise<T>) =>
    runWithDbContext(dbContext.system('sla-pause-gate'), fn);
  return {
    activate: () => asGate(activate),
    deactivate: () => asGate(deactivate),
    checkInvariants: () => asGate(checkInvariants),
    runStartupAction: (action: SlaPauseGateAction) => asGate(() => runStartupAction(action)),
  };
}

export type SlaPauseGateService = ReturnType<typeof createSlaPauseGateService>;
