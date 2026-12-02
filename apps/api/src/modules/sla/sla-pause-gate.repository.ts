import { Prisma, type Database, type TransactionClient } from '@pulsedesk/db';
import type { SlaPauseChanges } from '@pulsedesk/shared';
import { utcTimestamp as utc } from '../../lib/sql-time.ts';
import { pausedMsOf } from '../tickets/tickets.repository.ts';
import type { SlaPauseFacts, SlaPauseGate, SlaPauseGateState } from './sla-pause-gate.ts';

/** A ticket whose pause is running, as deactivation reads it under the table lock. */
export type RunningPause = {
  id: string;
  organizationId: string;
  status: 'PENDING';
  resolutionDueAt: Date | null;
  resolutionBreachedAt: Date | null;
  slaPausedAt: Date;
  slaPausedMs: number;
};

/** Everything activation and deactivation do, inside one transaction holding the gate locks. */
export type GateScope = {
  facts(): Promise<SlaPauseFacts>;
  /** Stamps every unstamped PENDING ticket with `at`; returns how many. */
  stampPendingTickets(at: Date): Promise<number>;
  runningPauses(): Promise<RunningPause[]>;
  /** Writes one ticket's ended pause; throws unless exactly that running pause was changed. */
  endPause(ticket: RunningPause, changes: SlaPauseChanges): Promise<void>;
  /** Moves the gate from `from` to `to` at `at`; throws unless exactly the one row changed. */
  setGate(from: SlaPauseGateState, to: SlaPauseGateState, at: Date): Promise<void>;
};

export type GateLockOptions = {
  /** How long to wait for the Ticket table lock (SET LOCAL lock_timeout). */
  lockTimeoutMs: number;
  /** Cap on any one statement, which bounds how long the table lock is held. */
  statementTimeoutMs: number;
  /**
   * Server-side cap on a pause between two statements of the transaction
   * (idle_in_transaction_session_timeout): if this process stalls or vanishes mid-transaction,
   * PostgreSQL rolls it back and releases the table lock on its own.
   */
  idleInTransactionTimeoutMs: number;
  /**
   * Prisma's interactive-transaction limit, above the ones above. When it expires Prisma rolls
   * the transaction back; its commit and its timeout take turns on one lock, so a transaction
   * that timed out is never committed afterwards.
   */
  transactionTimeoutMs: number;
};

export const DEFAULT_GATE_LOCK_OPTIONS: GateLockOptions = {
  lockTimeoutMs: 5_000,
  statementTimeoutMs: 20_000,
  idleInTransactionTimeoutMs: 10_000,
  transactionTimeoutMs: 30_000,
};

/** The gate row as stored, its times as exact UTC ISO text (to compare with an attempt). */
export type GateRecord = {
  state: SlaPauseGateState;
  contractVersion: number;
  activatedAt: string | null;
  deactivatedAt: string | null;
};

function milliseconds(name: string, value: number): string {
  // SET can't take a bind parameter, so the value is written into the statement: only ever a
  // positive integer from configuration, never request data.
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer of milliseconds`);
  }
  return `${value}ms`;
}

/** A timestamp(3) column (UTC, no zone) as ISO-8601 text with a Z, to the millisecond. */
const isoText = (column: string) =>
  Prisma.raw(`to_char("${column}", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

const dateOf = (iso: string | null) => (iso === null ? null : new Date(iso));

async function readGate(tx: TransactionClient | Database, lock: boolean) {
  const rows = await tx.$queryRaw<SlaPauseGate[]>`
    SELECT "state"::text AS "state", "contractVersion"
    FROM "SlaPauseGate" WHERE "id" = 1 ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
  return rows[0] ?? null;
}

async function readFacts(tx: TransactionClient | Database, lockGate: boolean) {
  const gate = await readGate(tx, lockGate);
  const [counts] = await tx.$queryRaw<{ paused: bigint; unstamped: bigint }[]>`
    SELECT count(*) FILTER (WHERE "slaPausedAt" IS NOT NULL) AS "paused",
           count(*) FILTER (WHERE "status" = 'PENDING' AND "slaPausedAt" IS NULL) AS "unstamped"
    FROM "Ticket"`;
  return {
    gate,
    pausedTickets: Number(counts?.paused ?? 0n),
    unstampedPendingTickets: Number(counts?.unstamped ?? 0n),
  } satisfies SlaPauseFacts;
}

/**
 * Data access for the SLA pause gate (docs/architecture/data-model.md, "SLA pause gate").
 *
 * Like the SLA sweep, this works across every organization with raw SQL (the tenant guard only
 * inspects model queries), and every ticket write names the ticket's own organization.
 */
export function createSlaPauseGateRepository(
  db: Database,
  options: GateLockOptions = DEFAULT_GATE_LOCK_OPTIONS,
) {
  const lockTimeout = milliseconds('lockTimeoutMs', options.lockTimeoutMs);
  const statementTimeout = milliseconds('statementTimeoutMs', options.statementTimeoutMs);
  const idleTimeout = milliseconds(
    'idleInTransactionTimeoutMs',
    options.idleInTransactionTimeoutMs,
  );

  return {
    /**
     * Runs `fn` in one READ COMMITTED transaction that holds the Ticket table in EXCLUSIVE mode
     * and the gate row FOR UPDATE, in that order (the order every gate writer and the seed use).
     * EXCLUSIVE blocks every ticket writer (row locks and updates) and the sweeps, but not plain
     * reads. The lock is the first statement to touch "Ticket", so it is never an upgrade. Any
     * failure, from a lock timeout to an error in `fn`, rolls everything back.
     */
    withGateLock<T>(fn: (scope: GateScope) => Promise<T>): Promise<T> {
      return db.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${lockTimeout}'`);
          await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${statementTimeout}'`);
          await tx.$executeRawUnsafe(
            `SET LOCAL idle_in_transaction_session_timeout = '${idleTimeout}'`,
          );
          await tx.$executeRaw`LOCK TABLE "Ticket" IN EXCLUSIVE MODE`;
          let gateLocked = false;

          return fn({
            async facts() {
              const facts = await readFacts(tx, !gateLocked);
              gateLocked = true;
              return facts;
            },

            stampPendingTickets(at) {
              return tx.$executeRaw`
                UPDATE "Ticket" SET "slaPausedAt" = ${utc(at)}
                WHERE "status" = 'PENDING' AND "slaPausedAt" IS NULL`;
            },

            async runningPauses() {
              // Times as explicit UTC ISO text: the columns hold UTC without a zone, and this
              // way nothing depends on how a zone-less timestamp is decoded.
              const rows = await tx.$queryRaw<
                {
                  id: string;
                  organizationId: string;
                  resolutionDueAt: string | null;
                  resolutionBreachedAt: string | null;
                  slaPausedAt: string;
                  slaPausedMs: bigint;
                }[]
              >`
                SELECT "id", "organizationId",
                       ${isoText('resolutionDueAt')} AS "resolutionDueAt",
                       ${isoText('resolutionBreachedAt')} AS "resolutionBreachedAt",
                       ${isoText('slaPausedAt')} AS "slaPausedAt",
                       "slaPausedMs"
                FROM "Ticket" WHERE "slaPausedAt" IS NOT NULL
                ORDER BY "organizationId", "id"`;
              return rows.map((row) => ({
                id: row.id,
                organizationId: row.organizationId,
                // I1 ("Ticket_sla_pause_check"): a pause start exists only while PENDING.
                status: 'PENDING' as const,
                resolutionDueAt: dateOf(row.resolutionDueAt),
                resolutionBreachedAt: dateOf(row.resolutionBreachedAt),
                slaPausedAt: new Date(row.slaPausedAt),
                slaPausedMs: pausedMsOf(row.slaPausedMs),
              }));
            },

            async endPause(ticket, changes) {
              if (changes.slaPausedAt !== null || changes.slaPausedMs === undefined) {
                throw new Error('Ending a pause must clear its start and set its total');
              }
              // updatedAt keeps its value: ending a pause this way is not an edit of the ticket.
              const due =
                changes.resolutionDueAt === undefined
                  ? Prisma.empty
                  : Prisma.sql`, "resolutionDueAt" = ${utc(changes.resolutionDueAt)}`;
              const count = await tx.$executeRaw`
                UPDATE "Ticket"
                SET "slaPausedAt" = NULL, "slaPausedMs" = ${BigInt(changes.slaPausedMs)} ${due}
                WHERE "organizationId" = ${ticket.organizationId}::uuid
                  AND "id" = ${ticket.id}::uuid
                  AND "slaPausedAt" = ${utc(ticket.slaPausedAt)}`;
              if (count !== 1) {
                throw new Error(`Ending the pause of ticket ${ticket.id} changed ${count} rows`);
              }
            },

            async setGate(from, to, at) {
              const stamp =
                to === 'ACTIVE'
                  ? Prisma.sql`"activatedAt" = ${utc(at)}`
                  : Prisma.sql`"deactivatedAt" = ${utc(at)}`;
              const count = await tx.$executeRaw`
                UPDATE "SlaPauseGate"
                SET "state" = ${to}::"SlaPauseGateState", ${stamp}, "updatedAt" = ${utc(at)}
                WHERE "id" = 1 AND "state" = ${from}::"SlaPauseGateState"`;
              if (count !== 1) {
                throw new Error(
                  `Moving the SLA pause gate from ${from} to ${to} changed ${count} rows`,
                );
              }
            },
          });
        },
        {
          isolationLevel: 'ReadCommitted',
          maxWait: options.lockTimeoutMs,
          timeout: options.transactionTimeoutMs,
        },
      );
    },

    /** The gate and ticket counts, read without locks (the startup invariant check). */
    readFacts(): Promise<SlaPauseFacts> {
      return readFacts(db, false);
    },

    /**
     * The gate row as committed, read in its own short transaction so that acquiring a
     * connection (maxWait) and the read itself (statement_timeout) are both bounded. Used to
     * settle whether an action whose COMMIT reply was lost did commit.
     */
    readGateRecord(): Promise<GateRecord | null> {
      return db.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${statementTimeout}'`);
          const rows = await tx.$queryRaw<GateRecord[]>`
            SELECT "state"::text AS "state", "contractVersion",
                   ${isoText('activatedAt')} AS "activatedAt",
                   ${isoText('deactivatedAt')} AS "deactivatedAt"
            FROM "SlaPauseGate" WHERE "id" = 1`;
          return rows[0] ?? null;
        },
        {
          isolationLevel: 'ReadCommitted',
          maxWait: options.lockTimeoutMs,
          timeout: options.transactionTimeoutMs,
        },
      );
    },
  };
}

export type SlaPauseGateRepository = ReturnType<typeof createSlaPauseGateRepository>;
