-- The resolution SLA pause gate (M9). See docs/architecture/data-model.md ("SLA pause gate").
--
-- Forward-only: 20261110000000_sla_pause_while_pending is left exactly as it was applied
-- (its columns, its backfill and "Ticket_sla_pause_check"). This migration only adds the gate:
-- one row saying whether the pause is in effect, so a pause start is only ever written by code
-- that knows about it (activation, and ticket writes that read the gate under their row lock).
--
-- The gate's first state is inferred from the data, and no ticket is changed:
-- - ACTIVE when any ticket already carries a pause start ("slaPausedAt"), i.e. the M8 migration's
--   backfill or M8 code has already paused tickets on this database;
-- - DORMANT otherwise (a fresh database, or one with no paused ticket), to be activated later
--   by the API (SLA_PAUSE_GATE_ACTION=activate), which stamps PENDING tickets with its own clock.
-- That keeps the invariant "DORMANT ⇒ no pause start" true from the first moment. An ACTIVE
-- gate with a PENDING ticket that has no pause start is not repaired here (how long it has
-- waited is unknowable): the API reports it at startup and activation refuses to run over it.
--
-- Rolling back by hand, if ever needed: DROP TABLE "SlaPauseGate"; DROP TYPE "SlaPauseGateState";
-- (code that reads the gate then refuses ticket status changes with a 503).

-- CreateEnum
CREATE TYPE "SlaPauseGateState" AS ENUM ('DORMANT', 'ACTIVE');

-- CreateTable
CREATE TABLE "SlaPauseGate" (
    "id" SMALLINT NOT NULL,
    "state" "SlaPauseGateState" NOT NULL,
    "contractVersion" INTEGER NOT NULL,
    "activatedAt" TIMESTAMP(3),
    "deactivatedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SlaPauseGate_pkey" PRIMARY KEY ("id")
);

-- ─────────────────────────────────────────────────────────────────────────────
-- Hand-written (Prisma can't model CHECK constraints or seed rows).
-- ─────────────────────────────────────────────────────────────────────────────

-- Exactly one gate, and only the contract this code understands (version 1).
ALTER TABLE "SlaPauseGate" ADD CONSTRAINT "SlaPauseGate_singleton_check" CHECK ("id" = 1);
ALTER TABLE "SlaPauseGate" ADD CONSTRAINT "SlaPauseGate_contract_version_check"
  CHECK ("contractVersion" = 1);

-- Validate the marker invariants the inference relies on before inferring anything. The CHECK
-- from the M8 migration already guarantees them; a failure here means that constraint is
-- missing or was bypassed, and nothing is repaired: the migration stops and rolls back.
DO $$
DECLARE
  misplaced bigint;
  negative bigint;
BEGIN
  SELECT count(*) FILTER (WHERE "slaPausedAt" IS NOT NULL AND "status" <> 'PENDING'),
         count(*) FILTER (WHERE "slaPausedMs" < 0)
    INTO misplaced, negative
    FROM "Ticket";
  IF misplaced > 0 OR negative > 0 THEN
    RAISE EXCEPTION 'SLA pause markers break Ticket_sla_pause_check (% pause starts outside PENDING, % negative totals); resolve them first', misplaced, negative;
  END IF;
END
$$;

-- The gate's first state, inferred as described above. updatedAt uses the column default:
-- this row is bookkeeping written once by the migration, never a ticket's SLA time.
INSERT INTO "SlaPauseGate" ("id", "state", "contractVersion")
SELECT 1,
       CASE WHEN EXISTS (SELECT 1 FROM "Ticket" WHERE "slaPausedAt" IS NOT NULL)
            THEN 'ACTIVE'::"SlaPauseGateState"
            ELSE 'DORMANT'::"SlaPauseGateState"
       END,
       1;

-- Re-check what was inferred: one row, and DORMANT only with no pause start anywhere.
DO $$
DECLARE
  gates bigint;
  gate_state "SlaPauseGateState";
  markers bigint;
  unstamped bigint;
BEGIN
  SELECT count(*) INTO gates FROM "SlaPauseGate";
  SELECT "state" INTO gate_state FROM "SlaPauseGate" WHERE "id" = 1;
  SELECT count(*) FILTER (WHERE "slaPausedAt" IS NOT NULL),
         count(*) FILTER (WHERE "status" = 'PENDING' AND "slaPausedAt" IS NULL)
    INTO markers, unstamped
    FROM "Ticket";
  IF gates <> 1 OR gate_state IS NULL THEN
    RAISE EXCEPTION 'SlaPauseGate must hold exactly one row (found %)', gates;
  END IF;
  IF gate_state = 'DORMANT' AND markers > 0 THEN
    RAISE EXCEPTION 'SlaPauseGate inferred DORMANT while % tickets carry a pause start', markers;
  END IF;
  -- Reported, never repaired: the API's startup check logs it too, and activation refuses.
  IF gate_state = 'ACTIVE' AND unstamped > 0 THEN
    RAISE WARNING 'SlaPauseGate is ACTIVE but % PENDING tickets have no pause start; see docs/architecture/data-model.md ("SLA pause gate")', unstamped;
  END IF;
END
$$;
