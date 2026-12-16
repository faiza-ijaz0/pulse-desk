-- Phase 3, M2.6: shadow row-level security policies. TEST DATABASES ONLY.
--
-- This is the one source of the RLS policies Phase 3 will put on the real tables. It is NOT a
-- migration: packages/db/src/testing.ts (applyShadowRls) applies it to the disposable test
-- database as the owner, and removeShadowRls takes it away again. M3 will copy it into a
-- migration, separately approved. It is idempotent: running it twice leaves the same state.
--
-- The approved matrix (docs/architecture/data-model.md, D6–D12):
-- - tenant context (app.org_id = X): every command on X's rows only; a row written or moved
--   into another organization fails WITH CHECK (SQLSTATE 42501);
-- - user context (app.user_id = U, no app.org_id): SELECT of U's own memberships and of the
--   organizations U belongs to, nothing else, no writes;
-- - no context, or a system operation (which sets nothing): no rows, no writes. Cross-tenant
--   system work goes through narrowly scoped SECURITY DEFINER functions (M2.6 Stage C);
-- - AuditLog and OrganizationDeletion: SELECT and INSERT in the tenant context only (they are
--   append-only; their UPDATE and DELETE have no policy);
-- - the owner (migrations, the development seed) bypasses: no FORCE ROW LEVEL SECURITY;
-- - User, Session, SlaPauseGate, JobSchedule and JobRun hold no tenant data: no RLS.
--
-- Both settings are read fail-closed: unset or empty matches nothing (NULLIF … ''), and a
-- value that is not a UUID is an error, never a match.

CREATE OR REPLACE FUNCTION pulsedesk_current_org_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.org_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION pulsedesk_current_user_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.user_id', true), '')::uuid $$;

-- Only the owner and the runtime role (granted by applyShadowRls) may call them.
REVOKE ALL ON FUNCTION pulsedesk_current_org_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION pulsedesk_current_user_id() FROM PUBLIC;

-- Organization: keyed by its own id.
ALTER TABLE "Organization" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pulsedesk_tenant ON "Organization";
CREATE POLICY pulsedesk_tenant ON "Organization" FOR ALL
  USING ("id" = pulsedesk_current_org_id())
  WITH CHECK ("id" = pulsedesk_current_org_id());
DROP POLICY IF EXISTS pulsedesk_user_select ON "Organization";
CREATE POLICY pulsedesk_user_select ON "Organization" FOR SELECT
  USING (
    pulsedesk_current_org_id() IS NULL
    AND "id" IN (
      SELECT m."organizationId" FROM "Membership" m
      WHERE m."userId" = pulsedesk_current_user_id()
    )
  );

-- Membership: the tenant's memberships, or (with no tenant) the user's own.
ALTER TABLE "Membership" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pulsedesk_tenant ON "Membership";
CREATE POLICY pulsedesk_tenant ON "Membership" FOR ALL
  USING ("organizationId" = pulsedesk_current_org_id())
  WITH CHECK ("organizationId" = pulsedesk_current_org_id());
DROP POLICY IF EXISTS pulsedesk_user_select ON "Membership";
CREATE POLICY pulsedesk_user_select ON "Membership" FOR SELECT
  USING (pulsedesk_current_org_id() IS NULL AND "userId" = pulsedesk_current_user_id());

-- Tenant-owned tables: every command, in the tenant context only.
ALTER TABLE "Invitation" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pulsedesk_tenant ON "Invitation";
CREATE POLICY pulsedesk_tenant ON "Invitation" FOR ALL
  USING ("organizationId" = pulsedesk_current_org_id())
  WITH CHECK ("organizationId" = pulsedesk_current_org_id());

ALTER TABLE "Team" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pulsedesk_tenant ON "Team";
CREATE POLICY pulsedesk_tenant ON "Team" FOR ALL
  USING ("organizationId" = pulsedesk_current_org_id())
  WITH CHECK ("organizationId" = pulsedesk_current_org_id());

ALTER TABLE "TeamMember" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pulsedesk_tenant ON "TeamMember";
CREATE POLICY pulsedesk_tenant ON "TeamMember" FOR ALL
  USING ("organizationId" = pulsedesk_current_org_id())
  WITH CHECK ("organizationId" = pulsedesk_current_org_id());

ALTER TABLE "Customer" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pulsedesk_tenant ON "Customer";
CREATE POLICY pulsedesk_tenant ON "Customer" FOR ALL
  USING ("organizationId" = pulsedesk_current_org_id())
  WITH CHECK ("organizationId" = pulsedesk_current_org_id());

ALTER TABLE "SlaPolicy" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pulsedesk_tenant ON "SlaPolicy";
CREATE POLICY pulsedesk_tenant ON "SlaPolicy" FOR ALL
  USING ("organizationId" = pulsedesk_current_org_id())
  WITH CHECK ("organizationId" = pulsedesk_current_org_id());

ALTER TABLE "SlaTarget" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pulsedesk_tenant ON "SlaTarget";
CREATE POLICY pulsedesk_tenant ON "SlaTarget" FOR ALL
  USING ("organizationId" = pulsedesk_current_org_id())
  WITH CHECK ("organizationId" = pulsedesk_current_org_id());

ALTER TABLE "Ticket" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pulsedesk_tenant ON "Ticket";
CREATE POLICY pulsedesk_tenant ON "Ticket" FOR ALL
  USING ("organizationId" = pulsedesk_current_org_id())
  WITH CHECK ("organizationId" = pulsedesk_current_org_id());

ALTER TABLE "Message" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pulsedesk_tenant ON "Message";
CREATE POLICY pulsedesk_tenant ON "Message" FOR ALL
  USING ("organizationId" = pulsedesk_current_org_id())
  WITH CHECK ("organizationId" = pulsedesk_current_org_id());

ALTER TABLE "Tag" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pulsedesk_tenant ON "Tag";
CREATE POLICY pulsedesk_tenant ON "Tag" FOR ALL
  USING ("organizationId" = pulsedesk_current_org_id())
  WITH CHECK ("organizationId" = pulsedesk_current_org_id());

ALTER TABLE "TicketTag" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pulsedesk_tenant ON "TicketTag";
CREATE POLICY pulsedesk_tenant ON "TicketTag" FOR ALL
  USING ("organizationId" = pulsedesk_current_org_id())
  WITH CHECK ("organizationId" = pulsedesk_current_org_id());

ALTER TABLE "TicketEvent" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pulsedesk_tenant ON "TicketEvent";
CREATE POLICY pulsedesk_tenant ON "TicketEvent" FOR ALL
  USING ("organizationId" = pulsedesk_current_org_id())
  WITH CHECK ("organizationId" = pulsedesk_current_org_id());

-- Append-only tables: read and append in the tenant context; no UPDATE or DELETE policy.
ALTER TABLE "AuditLog" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pulsedesk_tenant_select ON "AuditLog";
CREATE POLICY pulsedesk_tenant_select ON "AuditLog" FOR SELECT
  USING ("organizationId" = pulsedesk_current_org_id());
DROP POLICY IF EXISTS pulsedesk_tenant_insert ON "AuditLog";
CREATE POLICY pulsedesk_tenant_insert ON "AuditLog" FOR INSERT
  WITH CHECK ("organizationId" = pulsedesk_current_org_id());

ALTER TABLE "OrganizationDeletion" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pulsedesk_tenant_select ON "OrganizationDeletion";
CREATE POLICY pulsedesk_tenant_select ON "OrganizationDeletion" FOR SELECT
  USING ("organizationId" = pulsedesk_current_org_id());
DROP POLICY IF EXISTS pulsedesk_tenant_insert ON "OrganizationDeletion";
CREATE POLICY pulsedesk_tenant_insert ON "OrganizationDeletion" FOR INSERT
  WITH CHECK ("organizationId" = pulsedesk_current_org_id());
