-- Audit integrity and the inbox's "Recently updated" index. See docs/architecture/data-model.md
-- ("Audit integrity").
--
-- 1. "OrganizationDeletion": a global, append-only record that an organization was deleted
--    (who, when, how much went with it). Deleting an organization cascades to its audit
--    entries, so this is the lasting record. No foreign keys, no names, emails or IPs.
-- 2. "AuditLog" becomes append-only at the database level:
--    - UPDATE is refused, except the one change the schema itself makes: the actor foreign
--      key's ON DELETE SET NULL (actor set to NULL, every other column unchanged). That update
--      comes from PostgreSQL's referential-action trigger on "User", so this trigger then runs
--      nested (pg_trigger_depth() > 1); the same change sent directly is refused;
--    - DELETE is refused while the entry's organization still exists, so the cascade from
--      deleting an organization (which removes the organization row first) still works;
--    - TRUNCATE is refused.
-- 3. "Ticket"("organizationId", "updatedAt", "number"): the keyset order of the ticket list's
--    `sort=updated` (and quick search), which no existing index covered.
--
-- Limits: these triggers stop application bugs and stray SQL, not a database owner or
-- superuser, who can disable or drop them (or set session_replication_role = replica).
--
-- The index is built without CONCURRENTLY (migrations run in a transaction), so it briefly
-- blocks ticket writes while it builds; at portfolio scale that is well under a second.
--
-- Rolling back by hand, if ever needed:
--   DROP TRIGGER "AuditLog_append_only_update" ON "AuditLog";
--   DROP TRIGGER "AuditLog_append_only_delete" ON "AuditLog";
--   DROP TRIGGER "AuditLog_append_only_truncate" ON "AuditLog";
--   DROP TRIGGER "OrganizationDeletion_append_only" ON "OrganizationDeletion";
--   DROP TRIGGER "OrganizationDeletion_append_only_truncate" ON "OrganizationDeletion";
--   DROP FUNCTION "audit_log_guard_update"(); DROP FUNCTION "audit_log_guard_delete"();
--   DROP FUNCTION "refuse_append_only_change"();
--   DROP TABLE "OrganizationDeletion"; DROP INDEX "Ticket_organizationId_updatedAt_number_idx";

-- CreateTable
CREATE TABLE "OrganizationDeletion" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "slug" TEXT NOT NULL,
    "deletedByUserId" UUID NOT NULL,
    "requestId" TEXT,
    "memberCount" INTEGER NOT NULL,
    "ticketCount" INTEGER NOT NULL,
    "customerCount" INTEGER NOT NULL,
    "deletedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrganizationDeletion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OrganizationDeletion_organizationId_idx" ON "OrganizationDeletion"("organizationId");

-- CreateIndex
CREATE INDEX "OrganizationDeletion_deletedAt_idx" ON "OrganizationDeletion"("deletedAt");

-- CreateIndex
CREATE INDEX "Ticket_organizationId_updatedAt_number_idx" ON "Ticket"("organizationId", "updatedAt", "number");

-- ─────────────────────────────────────────────────────────────────────────────
-- Hand-written (Prisma can't model triggers).
-- ─────────────────────────────────────────────────────────────────────────────

-- Refuses any change to an append-only table (row-level UPDATE/DELETE and TRUNCATE).
CREATE FUNCTION "refuse_append_only_change"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION '% on "%" is not allowed: the table is append-only', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$fn$;

-- AuditLog UPDATE: only the actor foreign key's ON DELETE SET NULL may change a row. It runs
-- inside the foreign key's own trigger (depth 2 here); a direct UPDATE runs at depth 1.
CREATE FUNCTION "audit_log_guard_update"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF pg_trigger_depth() > 1
     AND OLD."actorUserId" IS NOT NULL
     AND NEW."actorUserId" IS NULL
     AND (NEW."id", NEW."organizationId", NEW."action", NEW."targetType", NEW."targetId",
          NEW."metadata", NEW."requestId", NEW."ipAddress", NEW."createdAt")
         IS NOT DISTINCT FROM
         (OLD."id", OLD."organizationId", OLD."action", OLD."targetType", OLD."targetId",
          OLD."metadata", OLD."requestId", OLD."ipAddress", OLD."createdAt") THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'UPDATE on "AuditLog" is not allowed: the table is append-only'
    USING ERRCODE = 'insufficient_privilege';
END;
$fn$;

-- AuditLog DELETE: only once the entry's organization is gone (the delete cascade).
CREATE FUNCTION "audit_log_guard_delete"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "Organization" WHERE "id" = OLD."organizationId") THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'DELETE on "AuditLog" is not allowed: entries go only with their organization'
    USING ERRCODE = 'insufficient_privilege';
END;
$fn$;

CREATE TRIGGER "AuditLog_append_only_update" BEFORE UPDATE ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION "audit_log_guard_update"();
CREATE TRIGGER "AuditLog_append_only_delete" BEFORE DELETE ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION "audit_log_guard_delete"();
CREATE TRIGGER "AuditLog_append_only_truncate" BEFORE TRUNCATE ON "AuditLog"
  FOR EACH STATEMENT EXECUTE FUNCTION "refuse_append_only_change"();

CREATE TRIGGER "OrganizationDeletion_append_only" BEFORE UPDATE OR DELETE ON "OrganizationDeletion"
  FOR EACH ROW EXECUTE FUNCTION "refuse_append_only_change"();
CREATE TRIGGER "OrganizationDeletion_append_only_truncate" BEFORE TRUNCATE ON "OrganizationDeletion"
  FOR EACH STATEMENT EXECUTE FUNCTION "refuse_append_only_change"();
