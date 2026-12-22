# Data Model and Tenant Isolation

> The source of truth is [`packages/db/prisma/schema.prisma`](../../packages/db/prisma/schema.prisma)
> and its migrations in `packages/db/prisma/migrations/`. Changes made while moving the
> original design draft into the codebase are listed in [§4](#4-schema-changes-from-the-design-draft).

## 1. Entities

### Global (not owned by a tenant)

| Entity                   | Purpose                   | Notes                                                                                                                                                                                   |
| ------------------------ | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **User**                 | A person who can sign in  | Email is globally unique, stored lower-cased. One user may belong to several organizations.                                                                                             |
| **Session**              | Server-side login session | Stores only an HMAC of the cookie token. Holds `activeOrganizationId`, `lastSeenAt` (idle timeout), `expiresAt` (absolute timeout) and `revokedAt`.                                     |
| **Organization**         | The tenant                | `slug` is unique. `ticketSequence` issues per-org ticket numbers (#1, #2, …).                                                                                                           |
| **OrganizationDeletion** | Deletion tombstone        | Append-only record that an organization was deleted: its ID and slug, the deleting user's ID, request ID, counts and time. No foreign keys, so it outlives both. See "Audit integrity". |

- **`JobSchedule`**, **`JobRun`**: the durable background-job scheduler's state (one row per
  job; one row per claimed run). Global: the jobs sweep every organization. They hold timestamps,
  counters, aggregate counts and error codes only, never customer data. Used only with
  `JOB_SCHEDULER=durable`; constraints and design in [background-jobs.md](./background-jobs.md).

### Tenant-scoped (every row has `organizationId`)

| Entity                  | Purpose                                            | Key relationships / constraints                                                                                                                                         |
| ----------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Membership**          | A user's role within an organization               | `(organizationId, userId)` unique. Role: `OWNER` \| `ADMIN` \| `AGENT`. Assignment and team membership point at _memberships_, so only current members can be assigned. |
| **Invitation**          | Pending invite to join an org                      | Stores only a hash of the invite token; expires after 7 days; ends once, accepted or revoked; one open per email (auth-and-sessions.md §11).                            |
| **Team**                | Group of agents (e.g. "Billing")                   | Unique name per org.                                                                                                                                                    |
| **TeamMember**          | Membership ↔ Team join                             | Composite FKs to both Team and Membership in the same org.                                                                                                              |
| **Customer**            | End user who raises tickets                        | `(organizationId, email)` unique. Not a login identity in v1.                                                                                                           |
| **SlaPolicy**           | Named set of SLA targets                           | One default per org (partial unique index added in the migration).                                                                                                      |
| **SlaTarget**           | First-response and resolution minutes per priority | `(slaPolicyId, priority)` unique.                                                                                                                                       |
| **Ticket**              | A support request                                  | `(organizationId, number)` unique. Status, priority, channel, assignee, team, SLA due/met timestamps.                                                                   |
| **Message**             | A conversation entry on a ticket                   | Author is an agent, a customer or the system. `PUBLIC` replies or `INTERNAL` notes.                                                                                     |
| **Tag** / **TicketTag** | Free-form labels                                   | Unique tag name per org.                                                                                                                                                |
| **TicketEvent**         | Append-only ticket timeline                        | Drives the activity feed and analytics ([analytics.md](./analytics.md)): first-response time, resolution time, breach counts, agent throughput.                         |
| **AuditLog**            | Administrative actions                             | Role changes, invites, SLA policy edits, with actor, IP and `requestId`.                                                                                                |

### Relationship sketch

```
Organization ─┬─< Membership >── User ──< Session
              ├─< Invitation
              ├─< Team ──< TeamMember >── Membership
              ├─< Customer ──< Ticket
              ├─< SlaPolicy ──< SlaTarget
              │        └──────< Ticket
              ├─< Tag ──< TicketTag >── Ticket
              ├─< Ticket ─┬─< Message
              │           ├─< TicketEvent
              │           ├── assignee → Membership (same org)
              │           └── team     → Team       (same org)
              └─< AuditLog
```

### Ticket lifecycle

```
OPEN ──► PENDING (waiting on customer) ──► OPEN (customer replied)
  │  ╲
  │   ► ON_HOLD (waiting on third party) ──► OPEN
  ▼
SOLVED ──(agent reopens; customer reply, planned)──► OPEN
  │
  └──(auto-close sweep, after the organization's delay)──► CLOSED   (terminal and read-only)
```

The rules are enforced by one pure function, `transitionTicketStatus` in
`packages/shared/src/ticket-lifecycle.ts`, used by the API and the auto-close sweep. The
"Customer reply" column is defined but not reachable yet: customers can't reply until email
intake or a portal exists (planned).

| From      | Agent may move to                      | Customer reply | System   |
| --------- | -------------------------------------- | -------------- | -------- |
| `OPEN`    | `PENDING`, `ON_HOLD`, `SOLVED`         | —              | —        |
| `PENDING` | `OPEN`, `ON_HOLD`, `SOLVED`            | `OPEN`         | —        |
| `ON_HOLD` | `OPEN`, `PENDING`, `SOLVED`            | `OPEN`         | —        |
| `SOLVED`  | `OPEN` (reopen)                        | `OPEN`         | `CLOSED` |
| `CLOSED`  | — (read-only: no updates, no messages) | —              | —        |

Entering `SOLVED` stamps `solvedAt`; reopening clears it; entering `CLOSED` stamps `closedAt`.
Ticket numbers come from an atomic increment of `Organization.ticketSequence` inside the
creation transaction (the row lock serializes concurrent creations). Updates and messages
lock the ticket row, so each sees fresh state and writes one `TicketEvent` per changed field.

SLA clocks: `firstResponseDueAt` is met by the first `PUBLIC` agent message.
`resolutionDueAt` is met by the transition to `SOLVED`. v1 uses **calendar time**. Due dates
come from the organization's default SLA policy at creation and follow priority changes
while still unmet. A due date that has already been reached is kept, so changing the
priority can't turn a missed target back into one on track.
Business-hours calendars are planned later.

**Resolution pause while `PENDING` (M8).** Only the resolution SLA pauses, and only while the
ticket is `PENDING` (waiting on the customer); first response never pauses, and `ON_HOLD` keeps
running. Two `Ticket` columns hold it:

- `slaPausedAt` (`timestamp(3)`, nullable): when the current pause began. Set on entering
  `PENDING`, cleared on leaving it; never set on any other status.
- `slaPausedMs` (`BIGINT`, default 0): the total of finished pauses, in milliseconds.

Leaving `PENDING` (to `OPEN`, `ON_HOLD` or `SOLVED`) adds the pause to `slaPausedMs` and pushes
`resolutionDueAt` out by it, but only if the pause began at or before the due date and no
breach was recorded: a pause never rescues a missed target. Stored due dates therefore include
every finished pause. While paused, `evaluateSla` reads the clock at `slaPausedAt` and reports
`paused` (or `breached` if it was already overdue then); the at-risk window excludes
`slaPausedMs`. A priority change recomputes the resolution due date as creation + new target +
`slaPausedMs` (an open pause is added when it ends), unless the due date was already reached at
the clock's reading. All of this runs inside the ticket write, under its row lock
(`packages/shared/src/sla-pause.ts`), so repeated or concurrent resumes count a pause once.
The breach sweep never breaches a paused resolution and never writes the pause columns; the
dashboard SQL classifies `paused` the same way as `evaluateSla`.

The migration `20261110000000_sla_pause_while_pending` backfills `slaPausedAt` to the migration
time for tickets already `PENDING`: they start pausing then, with no retroactive credit. It adds
`Ticket_sla_pause_check`: `("slaPausedAt" IS NULL OR "status" = 'PENDING') AND "slaPausedMs" >= 0`.

`slaPausedMs` is read as a JavaScript `bigint` by Prisma and converted to a number at the
repository boundary (`pausedMsOf`); it is never serialized. API ticket responses carry
`slaPausedAt` (ISO string or `null`) and the computed `sla` state only.

#### SLA pause gate (M9)

The pause is switched on and off by a one-row table, `SlaPauseGate` (`DORMANT` or `ACTIVE`,
plus a contract version), so a pause start is only ever written by code that knows about it.
Code: `apps/api/src/modules/sla/sla-pause-gate*.ts`; migration
`20261130000000_sla_pause_gate`. The M8 migration above is left exactly as it was applied.

Invariants (I1 is enforced by the database; I2 and I3 by the gate's writers; I4 by CHECKs):

| ID  | Statement                                                                                       |
| --- | ----------------------------------------------------------------------------------------------- |
| I1  | `slaPausedAt` is set only on a `PENDING` ticket; `slaPausedMs >= 0` (`Ticket_sla_pause_check`). |
| I2  | Gate `DORMANT` ⇒ no ticket has `slaPausedAt`. (`slaPausedMs > 0`, banked earlier, is allowed.)  |
| I3  | Gate `ACTIVE` ⇒ every `PENDING` ticket has `slaPausedAt`.                                       |
| I4  | Exactly one gate row (`id = 1`) on contract version 1.                                          |

**First state.** The gate migration changes no ticket. It infers `ACTIVE` if any ticket already
has a pause start (the M8 backfill or M8 code paused tickets on this database), otherwise
`DORMANT`, so I2 holds from the start. Before inferring, it checks I1 and stops if it is broken;
afterwards it checks I2 and the single row. An inferred `ACTIVE` gate with an unstamped `PENDING`
ticket (I3 broken) is not repaired: the migration raises a warning, the API logs it at startup,
and activation refuses to run over it.

**Activation and deactivation** run in the API process with the same injected `Clock` as ticket
writes, as the startup action `SLA_PAUSE_GATE_ACTION` (`none` by default, `activate` or
`deactivate`), before the server listens. Each is one READ COMMITTED transaction:
`SET LOCAL lock_timeout` (5 s), `statement_timeout` (20 s) and
`idle_in_transaction_session_timeout` (10 s), then `LOCK TABLE "Ticket" IN EXCLUSIVE MODE` as
the first statement touching tickets, then the gate row `FOR UPDATE`, then a check of the
invariants, then the writes. Prisma bounds getting a connection (`maxWait`, 5 s) and the whole
transaction (`timeout`, 30 s); its commit and its timeout rollback take turns on one lock, so a
transaction that timed out is never committed afterwards.

| Situation                                 | `activate`                                                          | `deactivate`                                                                                                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DORMANT`, no pause start                 | Stamps every unstamped `PENDING` ticket and the gate with one `now` | No-op                                                                                                                                                          |
| `ACTIVE`, I3 holds                        | No-op                                                               | Ends every pause at one captured `now`, as leaving `PENDING` does (banked; due date moved unless breached or already overdue), then the gate at the same `now` |
| `ACTIVE`, unstamped `PENDING` (I3 broken) | Refused                                                             | As above; unstamped tickets get no credit                                                                                                                      |
| `DORMANT` with pause starts (I2 broken)   | Refused                                                             | Refused                                                                                                                                                        |
| Gate row missing, or another contract     | Refused                                                             | Refused                                                                                                                                                        |
| Lock timeout, any error, crash, timeout   | Rolled back: nothing changed                                        | Rolled back: nothing changed                                                                                                                                   |

Neither changes `updatedAt` or status. Deactivation re-checks I2 before committing.

**Startup outcome.** The startup action is awaited to the end; nothing races it with a timer, so
when the server starts listening the transaction has committed or rolled back and nothing of it
can land later. If it fails, the API reads the gate back and logs whether this attempt's change
is there: the gate records the attempt's exact instant (`activatedAt` / `deactivatedAt`), so a
`COMMIT` whose reply was lost is reported as `committed`, a rollback as `not_committed`, a
failure before the attempt chose its instant (a lock timeout) as `not_attempted`, and an
unreachable database as `unknown` (run the action again: it is idempotent). The instance then
keeps serving; this is safe whatever the outcome, because every ticket write reads the gate
under its own row lock and follows the state actually committed. There is no automatic retry.
After the server listens, a read-only invariant check logs violations and repairs nothing.

How long the startup action can delay listening: up to `maxWait` (which, in Prisma 7, also
bounds opening the pooled connection) + the transaction `timeout` + one in-flight statement
(bounded by `statement_timeout`), and the same again for the read-back. One case is not bounded
on the API side: a connection that dies silently while a statement is in flight (no TCP error,
no keepalive), because Prisma's timeout rollback waits for that statement. The instance then
does not start listening and its health check fails: visible, not silent. PostgreSQL, for its
part, rolls the transaction back and releases the table lock on its own
(`statement_timeout`, `idle_in_transaction_session_timeout`).

**Ticket writes.** Only a `PATCH` that actually changes the status (to a status other than the
current one) reads the gate: a plain read right after locking the ticket row, never before;
ticket write transactions are pinned to READ COMMITTED. Activation's EXCLUSIVE lock conflicts
with that row lock, so the gate can't change between the read and the commit, and the read sees
any change committed before the lock was granted. `ACTIVE`: the M8 pause rules apply.
`DORMANT`: no pause start is written (the pre-M8 behaviour), and a ticket that has one is
refused as an I2 violation (500). A missing gate or another contract version refuses the write
with 503 — the whole request, including any other fields sent with the status.

Every other edit (priority, assignee, team, tags; or a `status` equal to the current one) never
reads the gate, so it keeps working whatever the gate's state, even with the gate missing. None
of them writes pause columns. A priority change still reads the ticket's stored pause columns
(finished pauses in `slaPausedMs`, and a running pause start while `PENDING`), exactly as the
breach sweep and the dashboard do; I2 keeps those columns consistent with the gate. Ticket
creation, replies, auto-close and member, team or tag unassignment don't read the gate either.
Neither does the breach sweep: it re-reads each ticket under its row lock, and rows are
self-describing under I2.

**Seed.** The development seed takes `LOCK TABLE "Ticket" IN ROW EXCLUSIVE MODE` as its first
statement and then reads the gate `FOR SHARE`, in the same READ COMMITTED transaction, before
writing anything. `ACTIVE`: seeded `PENDING` tickets get a pause start as before; `DORMANT`:
none. It never changes the gate, and refuses to run (rolling back) if the gate is missing or on
another contract.

Why ROW EXCLUSIVE is enough, and why not EXCLUSIVE:

- ROW EXCLUSIVE conflicts with EXCLUSIVE, so the seed and the gate's activation or deactivation
  run strictly one after the other. Whichever is granted its Ticket lock first finishes first;
  the other's next statements (READ COMMITTED) see its committed result. If the seed went first
  under `DORMANT`, activation stamps the seeded `PENDING` tickets; under `ACTIVE` they are
  already stamped. If activation went first, the seed reads the new state. Nothing else changes
  the gate, and the gate is only changed after taking EXCLUSIVE, so it can't change during a seed.
- ROW EXCLUSIVE does not conflict with ROW SHARE (`SELECT … FOR UPDATE`) or ROW EXCLUSIVE
  (`INSERT`/`UPDATE`/`DELETE`), the only Ticket table locks API writes take, so the seed adds no
  table-level waiting between itself and the API. An EXCLUSIVE seed lock did: ticket creation
  locks the Organization row (numbering) before it needs ROW EXCLUSIVE on `"Ticket"`, while the
  seed would hold EXCLUSIVE and then need that Organization row to delete it, a deadlock. Ticket
  updates (reference rows `FOR KEY SHARE`, then the ticket) and member, team or tag removals
  (their row, then tickets) formed the same cycle against the seed's cascading deletes.
- The seed's own deletes and inserts take ROW EXCLUSIVE anyway, so its lock is never upgraded,
  and the gate row is always taken after the Ticket table, as activation does.

**States that can't be repaired automatically**, only reported: I3 broken (the unstamped
ticket's waiting time is unknowable; deactivating then activating starts its pause from then);
I2 broken (pause starts of unknown origin: adopting them by setting `ACTIVE`, or ending them, is
a person's decision); a missing gate row or unknown contract; and pause starts already written
with the database clock by the M8 backfill.

**Rolling back to a pre-M8 API** requires deactivating the gate first and confirming it
(`DORMANT`, no `slaPausedAt` anywhere): a pre-M8 API moving a paused ticket out of `PENDING` fails
on `Ticket_sla_pause_check`. The gate may be `ACTIVE` without anyone activating it (inferred from
the M8 backfill). Procedure, and the complete hand-undo of both migrations: `docs/deployment.md`,
"Rolling back past the SLA pause (M8 and M9)".

**Limitations.**

1. **Clock skew across instances.** Each API process uses its own clock. A pause stamped by
   instance A (offset δA) and ended by instance B (offset δB) is credited
   `max(0, true pause + (δB − δA))`, and the due date moves by the same amount; the same holds
   for one host whose clock steps. Breach detection and timestamps are exact only to within the
   largest offset |δ|: a breach can be recorded up to |δ| early, or stamped before the stored
   due date. With one monotonic clock, a sweep's run-start `now` can only delay a breach to the
   next run, never record a false one. One serving instance is the documented deployment, but a
   rolling deploy briefly overlaps two, so exact credit across instances is not claimed.
2. **The M8 migration's own backfill and CHECK (the original M8 limitation).** The applied M8
   migration is kept byte-for-byte, so on a database that still has pre-M8 data it stamps
   `PENDING` tickets with the **database** clock (not the API's) and adds the CHECK. If pre-M8 API
   code (A0) is still serving while it applies, A0 moving a stamped ticket out of `PENDING` fails
   on `Ticket_sla_pause_check` (that request gets a 500; nothing is corrupted) until gate-aware
   code is running. Mitigation: apply migrations with the API stopped. Removing this entirely
   would mean rewriting an applied migration, which is not done.
3. **A0 after activation.** Pre-M8 code still serving after activation can move a ticket into
   `PENDING` without a pause start; that ticket's credit is lost, and the startup check reports
   it. Activate only once every serving instance is gate-aware (two-step rollout,
   `docs/deployment.md`).
4. **Activation pauses ticket writes.** Activation and deactivation hold the Ticket table in
   EXCLUSIVE mode, which stalls ticket writes and the sweeps (bounded by the timeouts above, and
   proportional to the number of `PENDING` or paused tickets). Plain reads continue. A seed
   running at the same time makes activation wait for it (and, past `lock_timeout`, fail with
   nothing changed); it never blocks API writes at the table level.
5. **Seed versus live writers (row level, as before M9).** The seed deletes and recreates its
   own organizations. API writes to those organizations at the same moment still meet it on row
   locks, as they did before the gate existed; any deadlock there is resolved by PostgreSQL
   aborting one side (the API write is retried; the seed can be re-run), with nothing half-done.
   The gate adds no new lock cycle.

Every organization gets a default policy (`Standard`, with `DEFAULT_SLA_TARGETS` from
`packages/shared/src/sla.ts`) in the same transaction that creates it at sign-up; the development
seed uses the same targets. Organizations created before that keep whatever policies they had:
nothing is backfilled, and existing tickets keep their due dates (or lack of them).

**SLA policies** (`apps/api/src/modules/sla-policies`, page `/sla`). v1 manages one policy per
organization, its default: the one new tickets take their due dates from. There is no API to
create, rename, delete or pick other policies.

- `GET /api/v1/sla-policy` (any member) returns `{ policy }`: its targets per priority, or
  `policy: null` when the organization has no default policy. A priority with no `SlaTarget` row
  is `null`; its tickets get no due dates.
- `PUT /api/v1/sla-policy` (`sla:manage`: owners and admins) replaces the targets of **every**
  priority (`updateSlaPolicyRequestSchema`, `packages/shared/src/sla-policies.ts`): whole
  minutes, 1 minute to 365 days, resolution at least first response (the last two match
  `SlaTarget_minutes_check`; the one-year cap is the API's). A missing or unknown priority, an
  extra field or an `organizationId` in the body is `400 VALIDATION_FAILED`; the organization is
  always the session's.
- One transaction, serialized per organization by a transaction-scoped advisory lock
  (`sla-policy:{organizationId}`). Only targets that differ are written, with one audit entry
  `sla_policy.updated` whose metadata lists exactly what changed
  (`{ targets: { HIGH: { resolutionMinutes: { from, to } } } }`, `from: null` for a target that
  was missing). A save that changes nothing writes nothing, not even `updatedAt` or an audit
  entry. An organization without a default policy gets one (`Standard`) on its first save,
  audited as `sla_policy.created` with all its targets; nothing creates it automatically. If a
  non-default policy already holds that name (only possible in older data), the save is
  `409 CONFLICT` and rolls back.

What a save means for tickets:

- **New tickets only.** Tickets created after the save commits take the new targets. Existing
  tickets keep their stored due dates; nothing is recalculated or backfilled. A ticket created
  while a save is in flight reads whichever targets were committed when it read them.
- **Priority changes use the current targets.** Changing an older ticket's priority recomputes
  its still-unmet, not-yet-reached due dates from its creation time with its policy's targets
  as they are now. Due dates already reached are kept, as before.
- **Breaches are history.** A recorded breach stays recorded, and `evaluateSla` is unchanged: it
  only reads stored due dates and breach markers.
- **No policy, no due dates.** A ticket created without a policy (`slaPolicyId` null) keeps no
  due dates for good, even after the organization saves a policy or the ticket's priority
  changes.

SLA state is evaluated by one pure function, `evaluateSla(ticket, now)` in
`packages/shared/src/sla.ts`, so every caller classifies a ticket the same way at a given moment:

- Each target is `none` (no due date: no SLA policy applied at creation), `on_track`,
  `at_risk` (no more than 25 % of the window from creation to due date left), `met` or
  `breached`. The ticket's overall status is the most urgent of the two, a breach first
  (`resolution_breached`, then `first_response_breached`).
- At exactly the due date a target is still met; one millisecond later an unmet target is
  breached. A reply or solve stamped exactly at the due date meets it.
- First response stops only at `firstRespondedAt`. Internal notes never set it, and solving a
  ticket without a public reply doesn't meet it: the clock keeps running against the due date.
- Resolution stops when the ticket leaves the active statuses (`solvedAt`, or `closedAt` if a
  closed ticket has none). Reopening keeps `resolutionDueAt`, so a ticket reopened after its due
  date is breached again at once.
- Due dates are used as stored; evaluation never recalculates them.
- A recorded breach is history. `firstResponseBreachedAt` / `resolutionBreachedAt` are set
  once, in the same transaction as the matching `SLA_*_BREACHED` event, and never cleared; while
  set, that target evaluates as `breached` whatever happens to the ticket or its due date later.
  They hold the time the breach was recorded (as does the event's `createdAt`); the event's
  `data.dueAt` is the deadline that was missed. Nothing is backfilled for tickets that existed
  before the markers (migration `20261027000000_sla_breach_markers_and_auto_close`).
- A first-response breach is recorded for any ticket without a public agent reply by the due
  date — or with a late one — even if it is `SOLVED` or `CLOSED`.

The API returns the evaluation as `sla` (`{ status, firstResponse, resolution }`) on every
ticket summary and detail, computed at response time with the request's clock. The web app
shows those states as they come; it never evaluates SLAs with the browser's clock.

**Breach sweep** (`apps/api/src/modules/sla`). Breaches are recorded by a sweep that runs inside
the API process every `SLA_SWEEP_INTERVAL_SECONDS` (default 60; `0` turns it off; never under
`NODE_ENV=test`). Each run:

1. Uses one `now` from the injected clock for the whole run.
2. Finds candidates per target with raw SQL that repeats the target's partial index predicate
   (`Ticket_first_response_breach_sweep_idx` / `Ticket_resolution_breach_sweep_idx`) plus
   `due < now`, ordered by `(due, id)` and continued with a keyset cursor. Times are passed as
   UTC text cast to `timestamp(3)`, never SQL `now()`, so the session's time zone can't shift
   the comparison. This is the API's one cross-organization read; it returns IDs only.
3. Handles each candidate in its own transaction: locks the row with `FOR UPDATE SKIP LOCKED`
   (scoped by `organizationId`; a row held by an agent's write or another sweep is skipped
   and retried next run), re-reads it, and re-evaluates it with `evaluateSla`. For each
   breached target whose marker is still null it adds one `SYSTEM` `SLA_*_BREACHED` event
   (`data.dueAt` = the missed deadline) unless one already exists, then sets the marker with an
   `IS NULL` condition. `updatedAt` is left unchanged: a breach isn't an edit.
4. Reads at most `SLA_SWEEP_BATCH_SIZE` (default 100) tickets per batch and 10 batches per
   target; whatever is left is found again by the next run.

Exactly-once comes from the row lock and the marker's `IS NULL` condition, with
`TicketEvent_one_sla_breach_per_ticket_key` as the backstop, so repeated, concurrent or
restarted runs never record a breach twice. Every write carries the ticket's own
`organizationId`. The scheduler starts only once the server is listening, never overlaps runs,
and on shutdown stops scheduling and lets a running sweep finish its current ticket before the
connection pool closes. **It assumes a single API instance** (see docs/deployment.md); more
instances stay correct thanks to the locks but would duplicate the scanning work.

**Auto-close** (`apps/api/src/modules/auto-close`). When `Organization.autoCloseEnabled` is
true, a `SOLVED` ticket closes once `Organization.autoCloseAfterMinutes` (default 5760, four
days; 1 minute to 1 year) have passed since **both** its `solvedAt` and its `updatedAt`: any
work on a solved ticket (a reply, a note, a property change) keeps it open for another full
delay. It is due exactly at that moment (inclusive). The delay is kept while auto-close is
off. Organizations created after the setting was added start enabled; those that already
existed start **disabled**, keeping the behaviour they had until an admin turns it on. Turning
it on applies to every solved ticket, including ones solved earlier (the settings page warns
about this). Admins and owners change both settings with `PATCH /api/v1/organization`
(audited as `organization.updated` with exactly the fields that changed).

A sweep inside the API process runs every `AUTO_CLOSE_SWEEP_INTERVAL_SECONDS` (default 300;
`0` turns it off; never under `NODE_ENV=test`), on the same scheduler as the breach sweep
(`lib/periodic-job.ts`: starts after the server listens, never overlaps, stops on shutdown).
Each run:

1. Uses one `now` from the injected clock.
2. Finds candidates with raw SQL over `Ticket_auto_close_sweep_idx` (repeating
   `"status" = 'SOLVED'`, bounded by `solvedAt <= now − 1 minute`), joined to each
   organization's setting, in `(solvedAt, id)` order with a keyset cursor and at most
   `AUTO_CLOSE_BATCH_SIZE` × 10 tickets per run. Times are UTC text cast to `timestamp(3)`.
3. Handles each candidate in its own transaction: locks the row with `FOR UPDATE SKIP LOCKED`
   (a ticket an agent is reopening or editing is skipped and retried next run), re-reads the
   ticket **and the organization's settings**, and re-decides. If still due, it applies the
   lifecycle transition (`transitionTicketStatus(…, 'CLOSED', 'system')`): `status = CLOSED`,
   `closedAt = updatedAt = now` (closure is a real state change, like an agent's), `solvedAt`
   kept — conditional on `status = 'SOLVED'` — and, only if that update happened, one
   `STATUS_CHANGED` event `{ from: 'SOLVED', to: 'CLOSED' }` with `actorType = SYSTEM` and no
   user. Both commit together or not at all.

Exactly-once comes from the row lock and the `SOLVED` condition: a closed ticket is never a
candidate again, and closed tickets are read-only for every writer. Repeated, retried and
concurrent runs therefore can't close a ticket twice or record a second event. Every write
carries the ticket's own `organizationId`. Like the breach sweep it assumes a single API
instance. There is no customer-reply API yet; when one exists, a reply reopens the ticket
through the same lock, so a stale auto-close decision can't override it.

### Search

Customer and global search use Prisma `contains` with `mode: 'insensitive'` (a bound
`ILIKE` parameter). Prisma does not escape LIKE wildcards, so the API escapes `\`, `%` and `_`
first (`apps/api/src/lib/like.ts`). There is no trigram index yet: matches scan the
organization's rows, which is fine at current sizes; a `pg_trgm` GIN index is the next step if
search gets slow.

The ticket list's keyset orders each have an index starting with `organizationId`:
`(organizationId, createdAt)` for newest/oldest, and `(organizationId, updatedAt, number)` for
"Recently updated" and quick search's subject matches (migration `20261205000000_audit_integrity`).

### Audit integrity

Migration `20261205000000_audit_integrity` makes the audit trail append-only in the database
itself, so neither an application bug nor stray SQL can rewrite history:

| Table                  | UPDATE                                                                                                     | DELETE                                                                                            | TRUNCATE |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | -------- |
| `AuditLog`             | Refused, except the actor foreign key's `ON DELETE SET NULL` (actor cleared, every other column unchanged) | Refused while the entry's organization exists, so the cascade from deleting an organization works | Refused  |
| `OrganizationDeletion` | Refused                                                                                                    | Refused                                                                                           | Refused  |

- **How the cascade is told apart:** the organization delete removes the `Organization` row
  before its cascade reaches `AuditLog`, so the `BEFORE DELETE` trigger allows a delete exactly
  when the entry's organization no longer exists in the transaction's view. A direct delete of
  a live organization's entries is refused.
- **The tombstone:** organization deletion writes one `OrganizationDeletion` row in the same
  transaction as the delete (`organizations.repository.ts`), so the record exists exactly when
  the deletion committed. It holds IDs, the slug, counts and the request ID only: no names,
  emails or IP addresses (the `organization.deleted` log line carries no IP either).
- **Limits:** triggers guard against the application and ordinary SQL, not against the database
  owner or a superuser, who can drop or disable them (or set `session_replication_role`). Real
  tamper evidence would need a separate, write-only store or hash chaining; out of scope.
- **Tests:** `apps/api/test/integration/audit-integrity.int.test.ts` covers refused UPDATE,
  DELETE and TRUNCATE, the allowed `SET NULL`, the cascade and the tombstone.

### Ticket timeline

`TicketEvent` is append-only. Its `data` column has a fixed shape per `type`, defined once in
`apps/api/src/modules/tickets/ticket-event-data.ts`; anything that writes events must produce
exactly that shape:

| `type`                                                    | `data`                                    |
| --------------------------------------------------------- | ----------------------------------------- |
| `CREATED`                                                 | `{}`                                      |
| `STATUS_CHANGED` / `PRIORITY_CHANGED`                     | `{ from, to }` (enum values)              |
| `ASSIGNED`                                                | `{ fromUserId, toUserId }` (UUID or null) |
| `TEAM_CHANGED`                                            | `{ fromTeamId, toTeamId }` (UUID or null) |
| `TAGS_CHANGED`                                            | `{ addedTagIds, removedTagIds }` (UUIDs)  |
| `MESSAGE_ADDED`                                           | `{ messageId, visibility }`               |
| `SLA_FIRST_RESPONSE_BREACHED` / `SLA_RESOLUTION_BREACHED` | `{ dueAt }` (ISO timestamp)               |

`actorType` says who caused an event: `USER` (with `actorUserId`, which becomes null if the
account is deleted) or `SYSTEM` (SLA sweeps, auto-close; never has a user). A null user alone
therefore never means "system". A ticket has at most one breach event per target.

Deleting a team or a tag also writes a `TEAM_CHANGED` / `TAGS_CHANGED` event on every
ticket that had it (team deletion first unassigns those tickets: Ticket → Team is NO ACTION),
plus an `AuditLog` entry with the number of tickets affected. Team and tag names are unique per
organization **regardless of case**: the database index is case-sensitive, so the API checks
case-insensitively inside a transaction holding the organization's row lock.

These IDs have no foreign keys, so `GET /api/v1/tickets/:number` resolves them **within the
ticket's organization only**: an ID from another tenant (or a deleted member, team or tag)
comes back with `name: null`. An event whose stored data doesn't match its schema is logged
and left out of the response rather than echoed as raw JSON.

## 2. Organization isolation strategy

**Model:** shared database, shared schema, tenant discriminator column (`organizationId`).
Isolation is enforced in layers, so one mistake doesn't leak data.

### Layer 1 — Tenant context comes only from the session

`organizationId` is **never** taken from the URL, query or body for authorization
purposes. The session middleware resolves `session.activeOrganizationId`, loads
the caller's `Membership` and builds:

```ts
type TenantContext = {
  organizationId: string;
  userId: string;
  role: Role;
  requestId: string;
};
```

If the membership no longer exists (the user was removed), the request fails with 401
and the session's active organization is cleared.

### Layer 2 — Repositories require `organizationId`

Every repository function for a tenant-scoped model takes `organizationId` as a
required argument and includes it in **every** `where` clause, including updates
and deletes:

```ts
// ✅ Correct — a lookup by id alone is never allowed for tenant data.
prisma.ticket.findFirst({ where: { id, organizationId } });
prisma.ticket.updateMany({ where: { id, organizationId }, data });

// ❌ Forbidden for tenant-scoped models.
prisma.ticket.findUnique({ where: { id } });
```

A Prisma client extension in `packages/db` (`src/tenant-guard.ts`, on by default outside
production) adds a runtime guard. It throws if a query on a tenant-scoped model lacks `organizationId` in `where`
(or in `data` for creates). The guard catches regressions. It does not replace
correct repository code.

### Layer 3 — Composite foreign keys (database guarantee)

Each tenant-scoped table that others reference has a `UNIQUE (organizationId, id)`
constraint. References inside a tenant use **composite** FKs:

```prisma
customer Customer @relation(fields: [organizationId, customerId],
                            references: [organizationId, id])
```

Even if application code is buggy, PostgreSQL **rejects** a ticket in org A that
points at a customer, team, assignee, SLA policy or tag in org B. Nullable
references (`assigneeUserId`, `teamId`) use PostgreSQL's default `MATCH SIMPLE`, so
the constraint applies only when the reference is set.

Consequence: these FKs use `onDelete: NoAction` (Prisma cannot `SetNull` half of a
composite key whose other column is required, and `Restrict` would break organization
deletion — see [§4](#4-schema-changes-from-the-design-draft)). Services must explicitly unassign
tickets before removing a member or deleting a team. This is a business rule
we want anyway.

### Concurrency

Writes that touch the same rows follow **one lock order**, so they wait for each other
instead of failing or deadlocking:

1. **Referenced rows first.** Ticket writes lock the members, teams and tags they assign
   `FOR KEY SHARE` while validating them, before touching the ticket. Deleting a team or tag
   locks that row `FOR UPDATE` first; removing a member locks the membership `FOR UPDATE`
   (a role change `FOR NO KEY UPDATE`) first.
2. **Then the Organization row** (ticket numbering; member role changes and removals).
3. **Then ticket rows.**

Consequences, each covered by a coordinated test in `concurrency.int.test.ts`:

- An assignment that validated a team, tag or member before it is deleted commits first; the
  delete then sees that ticket, unassigns it and records the matching timeline event.
- An assignment that arrives after the delete waits for it, then fails validation exactly like
  an unknown ID (400) — never a 500, never a dangling or silently removed reference.
- Team and tag name uniqueness is serialized per organization with a transaction-scoped
  advisory lock (not the Organization row, which ticket creation also locks).
- Invitation creation is serialized per organization the same way (`invitations:{organizationId}`).
  Accepting an invitation locks its row `FOR UPDATE`, so two uses of one link take turns.
- Invitation writes (create, revoke, accept, invitation sign-up) lock their **Organization row
  `FOR KEY SHARE` before any invitation row**. Removing or demoting a member locks the
  organization `FOR UPDATE` and then revokes that member's open invitations, so both follow
  "Organization, then the rows under it" and wait for each other instead of deadlocking (an
  insert's foreign-key check would otherwise take the organization lock last).
- SLA policy saves are serialized per organization the same way (`sla-policy:{organizationId}`),
  so two first saves can't both create a default policy and each audit entry's `from` is what
  the previous save left. Ticket writes never take this lock; they read committed targets.
- Customer edits and organization renames lock the row before reading it, so each audit entry's
  `from` is the value the previous edit left.
- Transactions aborted by a deadlock or serialization failure (P2034), or by a foreign key
  raced by a concurrent delete (P2003), are re-run from scratch up to three times
  (`apps/api/src/lib/transactions.ts`). This is a safety net; the lock order is the mechanism.
  When the statement PostgreSQL aborted is a raw query, such as the `SELECT … FOR UPDATE` /
  `FOR KEY SHARE` row locks most writers take first, Prisma reports every database error as
  P2010 ("Raw query failed") instead; the same deadlock (`40P01`) and serialization failure
  (`40001`) are recognized inside it (`postgresErrorCode` in `packages/db/src/errors.ts`) and
  retried the same way. Any other P2010 is a bug, not a race, and is never retried.
- Ownership transfer locks both membership rows (in user-ID order, `FOR NO KEY UPDATE`) and
  then the Organization row, like a role change, so it serializes with role changes, removals,
  leaving and another transfer. Leaving locks the leaver's membership `FOR UPDATE` like a removal.
- Organization deletion locks, in this order, every membership, team, tag, customer, SLA policy
  and SLA target of the organization (`FOR UPDATE`, each table in key order), then the
  Organization row, then deletes it (the cascade reaches tickets last). Writers that lock those
  rows before the organization row therefore finish first, and later ones find nothing. Two
  existing writers disagree with each other on membership-vs-team order (ticket writes lock
  members then teams; adding a team member locks the team then the member), so deletion can still
  meet one of them in a deadlock; PostgreSQL aborts one side and the bounded retry re-runs it.
- Ticket creation locks the Organization row `FOR KEY SHARE` after validating its references and
  before its first insert, the lock each insert's foreign-key check takes anyway (it conflicts
  only with `FOR UPDATE`, so concurrent creations don't block each other). A creation that
  arrives while a deletion holds the row waits, then finds no organization and answers 403
  `NO_ACTIVE_ORGANIZATION`, like any later request, instead of retrying into a foreign-key
  violation. A rename that waits behind a deletion gets the same answer. (Covered by coordinated
  tests in `organization-lifecycle.int.test.ts`.)
- Ticket creation also locks the organization's default SLA policy row `FOR KEY SHARE`, after
  validating its references and **before** the Organization row, and takes the new ticket's
  `slaPolicyId` and SLA targets from that locked row. Organization deletion locks every SLA policy
  `FOR UPDATE` before the Organization row too, so both take the two rows in the same order:
  whichever locks the policy row first goes first, and the other waits before it holds the
  Organization row. Before, the only policy lock was the ticket insert's foreign-key check, taken
  after the Organization row, so a creation and a deletion could each hold the row the other
  needed (a lock-order inversion that CI hit as a deadlock). A creation that waits behind a
  deletion there finds no policy and no organization, and answers 403 as above. This removes that
  one inversion; it is an ordering safeguard, not a guarantee that no deadlock can occur: the
  membership-vs-team case above remains (handled by the bounded retry), and a ticket for an
  existing customer still takes that customer's foreign-key lock after the Organization row.
  (Covered by a coordinated test in `organization-lifecycle.int.test.ts` that also checks
  PostgreSQL's deadlock counter.)
- The SLA pause gate's activation and deactivation take `LOCK TABLE "Ticket" IN EXCLUSIVE
MODE` first and the gate row second; ticket status writes lock their ticket row first and only
  then read the gate (no lock). Nothing locks the gate row and then touches tickets, so there is
  no cycle: activation waits for in-flight ticket writes, and later ones wait for it.
- Requests that change nothing write nothing: no timeline events, no audit entries.

Case-insensitive uniqueness of team and tag names is enforced twice: by the API (serialized
as above, for a friendly 409) and by the database, through unique indexes on
`("organizationId", lower("name"))` (migration `20261026000000_case_insensitive_team_tag_names`),
which also covers writes that bypass the API. The API maps a violation of either index to 409.

### Layer 4 — Tests that try to break it

Every tenant-scoped API endpoint gets an integration test that seeds **two**
organizations and checks that a user in org A:

- gets `404` when reading, updating or deleting org B's resources by ID;
- never sees org B's rows in list endpoints;
- cannot reference org B's IDs in request bodies (e.g. assign a ticket to org B's agent);
- (planned, with real-time updates) receives no Socket.IO events for org B's rooms.

### Future layer — PostgreSQL Row-Level Security (Phase 3, in progress)

RLS policies (`USING ("organizationId" = NULLIF(current_setting('app.org_id', true), '')::uuid)`)
will make isolation hold even for hand-written SQL, for a runtime role that is not the owner
and has no `BYPASSRLS`. No policy exists on the real tables yet, and production still
connects as the owner. The database context below is the application side, built first.

#### Database context (M2.1–M2.3: foundation and checks, inert in production)

`packages/db/src/db-context.ts` carries, per async scope (AsyncLocalStorage), who a query runs
for:

| Kind     | Meaning                                                     | Applies                        |
| -------- | ----------------------------------------------------------- | ------------------------------ |
| `none`   | nothing established (before authentication, outside scopes) | nothing                        |
| `user`   | a signed-in user outside any one organization               | `app.user_id`                  |
| `tenant` | one organization, for a user or (`userId` null) the system  | `app.org_id` (+ `app.user_id`) |
| `system` | one of a closed list of operations (`SYSTEM_OPERATIONS`)    | nothing                        |

- Contexts are built only by `dbContext.user/tenant/system`, which validate UUIDs and the
  system-operation allowlist, and are frozen. `runWithDbContext` refuses any other object
  (a hand-made or copied context), so none can be forged. `runWithDbContext(context, fn)` enters one and **awaits `fn`
  inside the scope**: Prisma promises are lazy (a query starts when awaited), so one awaited
  outside its scope runs with no context.
- Transitions only narrow: `none` → anything; `user` → the same user, that user in one
  organization, or an allowlisted system step; `tenant` → only the same tenant (never another
  organization); `system` → the same operation or one organization's work. Inside a
  transaction the context can't change at all.
- `createPrismaClient({ …, dbContext: { apply, violations } })` turns it on. Omitted (every
  caller today), the client is inert: no checks, nothing applied, behaviour unchanged.
  `apply: 'on'` applies the settings; `violations: 'enforce' | 'log'` decides whether a
  missing or wrong context throws (`DbContextViolationError`) or is reported; a mistyped mode
  is refused when the client is made. The rules (M2.3), for every model operation and all
  four raw methods, standalone or inside a transaction:

  | Context  | Raw SQL | Models it may use                                                                                       |
  | -------- | ------- | ------------------------------------------------------------------------------------------------------- |
  | `tenant` | yes     | any (PostgreSQL's policies decide)                                                                      |
  | `system` | yes     | any (allowlisted operations; their functions decide)                                                    |
  | `user`   | yes     | `CONTEXT_FREE_MODELS`, Membership, Organization, and relations among only those                         |
  | `none`   | no      | `CONTEXT_FREE_MODELS` (User, Session, SlaPauseGate, JobSchedule, JobRun) and relations among only those |

  Relations are followed wherever arguments name them (`select`, `include`, `_count`, `where`
  with `AND`/`OR`/`NOT` and `some`/`every`/`none`/`is`, `orderBy`, nested writes), using
  `MODEL_RELATIONS`, which a unit test keeps equal to the schema. So `user.findMany({ where:
{ memberships: { some: … } } })` needs a context, and in a user context
  `organization.findMany({ include: { tickets: true } })` needs a tenant one. Any model in no
  list (including one added later) needs a tenant context: new tables fail closed. A violation
  carries only the model, the operation, the context kind and the reason, never argument
  values or SQL.

- **Configuration (`apps/api`):** `DB_TENANT_CONTEXT` (`on`/`off`) and `DB_CONTEXT_VIOLATIONS`
  (`enforce`/`log`). Both unset (the default, and production today): no `dbContext`, so the
  client is inert. Either set: checks run, `apply` defaulting to `off` and violations to `log`.
  During M2, production refuses `on` and `enforce` at startup (decision D4). Violations are
  logged as `db_context_violation` (names only), each kind once and then at most once a minute
  with a `suppressed` count.
- **Tenant guard modes (M2.3):** `DB_TENANT_GUARD` (`enforce`/`log`/`off`; unset keeps the
  default: `enforce` outside production, `off` in production). `log` runs the same detection
  and reports `tenant_scope_violation` (names only) without changing the query or its result.
- **How settings reach PostgreSQL**, always `set_config(…, true)` (transaction-local, so a
  pooled connection never carries them on):
  - standalone operations run as `[set_config, query]` in one batch transaction;
  - `db.$transaction(fn)` and `runTransaction(db, fn, options)` open one real transaction in
    this order: Prisma's start with its isolation level → `READ ONLY` and `SET LOCAL` timeouts
    (`runTransaction` options) → `set_config` → the callback. PostgreSQL needs the isolation
    level before any query; `READ ONLY` and `SET LOCAL` may follow queries, so a callback that
    issues them itself still works;
  - `db.$transaction([...])` prepends `set_config` and returns only the caller's results; it
    refuses characteristics, which need an interactive transaction.
- The client is never the bare Prisma client: `$transaction` is routed through this path, and
  `$extends` is refused (a copy would not be routed). Operations already inside a transaction
  are recognised from Prisma's `__internalParams.transaction`, which is not public API:
  `packages/db/test/db-context.int.test.ts` pins it, so an upgrade that changes it fails there.
- ESLint refuses importing the bare client or adapter outside `packages/db/src/client.ts`,
  `$extends`, setting `app.*` with `set_config` by hand, and raw `BEGIN`/`COMMIT`/`ROLLBACK`/
  `SAVEPOINT`.
- **Transaction sites (M2.2):** application code (`apps/api/src`, the seed) opens every
  transaction with `runTransaction(db, fn, options)`; ESLint refuses calling `$transaction`
  there. Characteristics are options, not statements in the callback: the dashboard and
  analytics pass `readOnly: true` (with Repeatable Read), the SLA pause gate its lock,
  statement and idle-in-transaction timeouts, the job store its statement and lock timeouts
  (the heartbeat is now an interactive transaction, since a batch can't carry them).
  `runTransaction` calls the client's own `$transaction`, so test doubles that wrap it still
  see every transaction. Retries (`withTransactionRetry`) re-enter `runTransaction`, so each
  attempt applies the context again. Tests may still call `$transaction` directly to hold
  locks while staging races. `apps/api/test/integration/transaction-sites.int.test.ts` pins
  each site's characteristics.

- **HTTP requests (M2.4).** Express hands on by calling `next()`, so a helper that awaits only
  its own callback would leave the rest of the chain outside the context. Instead
  `continueIn(context, next)` (`apps/api/src/http/middleware/db-context.ts`) calls `next()`
  inside AsyncLocalStorage's `run` (`continueInDbContext`): every later middleware, the
  handler, its promises, `next(error)` and the error handlers inherit the context until that
  work ends, and the caller's scope is restored as soon as `next` returns, so nothing reaches
  another request. The transition points:
  - `authenticate` resolves the session cookie and sets **no** context: the lookup is
    context-free, and login, register and invitation sign-up replace the caller's identity,
    so they must not run as the cookie's user.
  - `requireAuth` → **user** (the ID comes only from the validated session).
  - `requireTenant` reads the membership in the user's context, then → **tenant** for the
    session's active organization. Path, query, body and headers are never used; a failure
    is `next(error)` and enters no tenant context.

  Explicit boundaries elsewhere:

  | Route or step                                  | Context                                                                         |
  | ---------------------------------------------- | ------------------------------------------------------------------------------- |
  | `GET /health`                                  | none (no database)                                                              |
  | `GET /health/ready`                            | system `health` (`databaseReadinessCheck`)                                      |
  | `GET /ops/jobs`                                | system `jobs`                                                                   |
  | register                                       | none; the new account in its own tenant (app-generated IDs, D2), then that user |
  | login                                          | none until the password checks out, then that user                              |
  | logout, session lookup                         | none (Session and User are context-free)                                        |
  | invitation preview, accept, sign-up (by token) | system `invitation-by-token`; then the user for the session                     |

- **Background and system work (M2.5).** Timers and the durable runner start their callbacks
  with no context, and each operation enters its own, one scope per call, so no context leaks
  from one job, tick or ticket to the next. Discovery and coordination use an allowlisted
  system operation; tenant-owned work runs in the owning organization's tenant context
  (no user). A ticket's organization comes from the discovered `Ticket` row, never from a job
  payload (jobs carry none), and the locked read matches `(organizationId, id)`, so a stale or
  wrong pair finds nothing; an ID that is not a UUID fails that ticket alone. A tenant context
  cannot switch to a system one, so none of this can start inside a request's scope.
  Transactions, locks, retries, leases and fencing are unchanged: each tenant scope is entered
  before its ticket's transaction (and every retry of it), never inside one.

  | Operation                                                                   | Context                                                         |
  | --------------------------------------------------------------------------- | --------------------------------------------------------------- |
  | SLA sweep: time source, candidate queries                                   | system `sla-sweep-discovery`                                    |
  | SLA sweep: lock, read, breach event and marker                              | tenant of the ticket's organization, one transaction per ticket |
  | Auto-close: time source, candidate query                                    | system `auto-close-discovery`                                   |
  | Auto-close: lock, settings, close and event                                 | tenant of the ticket's organization, one transaction per ticket |
  | Session cleanup (each batch)                                                | system `session-cleanup`                                        |
  | SLA pause gate: startup action, read-back, checks                           | system `sla-pause-gate`                                         |
  | Job store (probe, seed, schedules, claim, heartbeat, finish, prune, counts) | system `jobs`, per call                                         |
  | Job bodies                                                                  | none on entry; each enters its own (above)                      |
  | Development seed (one transaction)                                          | system `seed`                                                   |
  | Readiness check                                                             | system `health`                                                 |

  Waiting for M3 (RLS policies and SECURITY DEFINER functions): the cross-organization
  discovery queries, the pause gate's `LOCK TABLE "Ticket"` and its stamping and ending of
  pauses across organizations (D5), and invitation-by-token lookups need narrowly scoped
  SECURITY DEFINER functions once policies apply, because a system label alone grants no
  rows. Session cleanup and the job tables hold no tenant data. The seed runs as the owner,
  as migrations do.

Next steps (M2.6 onward) run every integration suite under shadow policies in the test
database; production stays inert (or `apply: 'off'` with `violations: 'log'`) throughout M2.

### Other isolation rules

- **Real-time (planned):** room names will be derived server-side (`org:{organizationId}`,
  `ticket:{ticketId}`). Joining a ticket room requires the same policy check as reading the ticket.
- **Jobs:** today's sweeps scan across organizations by design, but every write re-reads and
  locks the ticket row and records the ticket's own `organizationId`. Planned queue jobs will
  carry `organizationId` and re-load data through tenant-scoped repositories rather than
  trusting payload contents.
- **Caching / rate-limit keys:** prefixed with `organizationId` where they are tenant data.
- **Logs:** include `organizationId` for traceability. Never log message bodies or customer PII at `info` level.

## 3. Conventions

- Primary keys: UUID v4 generated by the Prisma client (`@default(uuid())` — there is no
  database-side default, so raw SQL inserts must supply IDs), stored as `uuid`.
  Ticket **numbers** are separate and per-org, for humans.
- All timestamps `timestamptz`, UTC. `createdAt` on every table, `updatedAt` on mutable ones.
- Naming: Prisma defaults (PascalCase tables, camelCase columns). Raw SQL must quote identifiers.
- Ticket numbers are allocated by `UPDATE "Organization" SET "ticketSequence" = "ticketSequence" + 1 … RETURNING`
  inside the ticket-creation transaction. The row lock serializes allocation per org.
- Migrations are generated by `prisma migrate dev`, reviewed, and committed. They are never edited after merging.
  Constraints Prisma can't express (partial unique index for default SLA policy,
  `CHECK` constraints) are added as hand-written SQL in the migration.

## 4. Schema changes from the design draft

The original design draft moved to `packages/db` with these deliberate changes:

| Change                                                                                                                          | Reason                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Generator `prisma-client-js` → `prisma-client`, output `packages/db/src/generated/prisma` (git-ignored, regenerated on install) | Prisma 7's TypeScript-first generator, used with the `@prisma/adapter-pg` driver adapter that Prisma 7 requires.                                                                                                                                                                                                                                                                                                                                                                   |
| Composite tenant FKs `onDelete: Restrict` → `NoAction` (Ticket → Customer / assignee / Team / SlaPolicy, Message → Customer)    | PostgreSQL checks `RESTRICT` immediately, row by row, so deleting an Organization could fail midway through its own cascade (a customer is removed while a ticket still references it). `NO ACTION` is checked when the cascaded delete of the referenced row completes, so same-depth references (Ticket → Customer) pass, while deleting a still-referenced row directly is rejected. Message → Customer needed one more step (next row). Both behaviors have integration tests. |
| Message → Customer FK made `DEFERRABLE INITIALLY DEFERRED` (migration `20261018000000_defer_message_customer_fk`)               | Messages are two cascade levels below Organization (via Ticket), Customers one. `NO ACTION` on Message → Customer was checked when the customer delete finished, before the deeper Ticket → Message cascade had run, so every organization delete (and every seed re-run) failed. The first CI run against real PostgreSQL exposed it. Deferring the check to commit lets the cascade finish; a direct delete of a customer who authored messages is still rejected, at commit.    |
| Hand-written SQL appended to the initial migration                                                                              | Constraints Prisma's schema language cannot express (below).                                                                                                                                                                                                                                                                                                                                                                                                                       |

### Constraints outside `schema.prisma`

| Constraint                                                                                                                | Purpose                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `SlaPolicy_one_default_per_org_key` — partial unique index on `("organizationId") WHERE "isDefault"`                      | At most one default SLA policy per organization.                                                |
| `Team_organizationId_lower_name_key`, `Tag_organizationId_lower_name_key` — unique on `("organizationId", lower("name"))` | Team and tag names are unique per organization regardless of case (migration `20261026000000`). |
| `Organization_ticketSequence_check`, `Ticket_number_check`                                                                | Ticket numbering stays positive.                                                                |
| `SlaTarget_minutes_check`                                                                                                 | First response > 0 and resolution ≥ first response.                                             |
| `Message_author_check`                                                                                                    | Author columns match `authorType` (a CUSTOMER message has a customer and no user, and so on).   |
| `Message_organizationId_authorCustomerId_fkey` — `DEFERRABLE INITIALLY DEFERRED`                                          | Checked at commit so organization cascades complete (see §4).                                   |

Added for SLA automation (migration `20261027000000_sla_breach_markers_and_auto_close`):

| Constraint                                                                                                                                                              | Purpose                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `TicketEvent_one_sla_breach_per_ticket_key` — partial unique index on `("ticketId", "type") WHERE "type" IN ('SLA_FIRST_RESPONSE_BREACHED', 'SLA_RESOLUTION_BREACHED')` | At most one breach event per ticket and target, so a repeated or concurrent sweep can't record a breach twice.                 |
| `TicketEvent_system_actor_check`                                                                                                                                        | A `SYSTEM` event has no `actorUserId`.                                                                                         |
| `Organization_autoCloseAfterMinutes_check`                                                                                                                              | Auto-close delay between 1 minute and 1 year.                                                                                  |
| `Ticket_first_response_breach_sweep_idx` — partial index on `("firstResponseDueAt")`                                                                                    | Tickets with a first-response due date, no breach recorded, and no reply or a late one. The sweep query repeats the predicate. |
| `Ticket_resolution_breach_sweep_idx` — partial index on `("resolutionDueAt")`                                                                                           | Tickets with a resolution due date, no breach recorded, and unsolved or solved late.                                           |
| `Ticket_auto_close_sweep_idx` — partial index on `("solvedAt") WHERE "status" = 'SOLVED'`                                                                               | Solved tickets, oldest solve first.                                                                                            |

Added for the SLA pause gate (migration `20261130000000_sla_pause_gate`; see "SLA pause gate"):

| Constraint                            | Purpose                                                 |
| ------------------------------------- | ------------------------------------------------------- |
| `SlaPauseGate_singleton_check`        | The gate is a single row, `id = 1`.                     |
| `SlaPauseGate_contract_version_check` | Only contract version 1, the one this code understands. |

Added for audit integrity (migration `20261205000000_audit_integrity`; see "Audit integrity"):

| Object                                                                                                         | Purpose                                                                     |
| -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `AuditLog_append_only_update` / `_delete` / `_truncate` triggers, functions `audit_log_guard_update`/`_delete` | `AuditLog` is append-only, except the actor `SET NULL` and the org cascade. |
| `OrganizationDeletion_append_only` / `_truncate` triggers, function `refuse_append_only_change`                | The tombstone table is append-only.                                         |

Prisma does not model these objects. When generating a future migration with
`pnpm db:migrate`, review the SQL and remove any statement that would drop them. (Prisma 7.10
can express partial indexes behind the `partialIndexes` preview feature; it is not enabled, so
these stay hand-written like the others. Expression indexes such as `lower("name")` can't be
expressed at all.)

Added for invitations (migration `20261031000000_invitation_lifecycle`; it stops and names any
existing rows that break these rules rather than change them). Rolling it back by hand needs
one extra step first: delete the invitations that have ended (`revokedAt` or `acceptedAt` set;
their history stays in `AuditLog`). Dropping `revokedAt` would otherwise turn revoked
invitations back into open ones, their links valid again for a later API.

| Constraint                                                                                                                                     | Purpose                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `Invitation_one_open_per_email_key` — partial unique index on `("organizationId", "email") WHERE "acceptedAt" IS NULL AND "revokedAt" IS NULL` | At most one open invitation per organization and email (expired ones count until replaced). |
| `Invitation_email_normalized_check`                                                                                                            | Emails are stored lower-cased and trimmed, so comparisons are exact.                        |
| `Invitation_role_check`                                                                                                                        | Nobody is invited as `OWNER`.                                                               |
| `Invitation_single_outcome_check`                                                                                                              | Accepted or revoked, never both; an acceptor implies acceptance.                            |
| `Invitation_acceptedByUserId_fkey` — `ON DELETE SET NULL`                                                                                      | Who accepted, kept while the account exists.                                                |

Added for durable background jobs (migration `20261209000000_durable_jobs`; see
[background-jobs.md](./background-jobs.md)). The durable scheduler's startup probe checks the
lease-related ones and falls back to timers (`SCHEMA_MISMATCH`) if any is missing.

| Constraint                                                                                                                                             | Purpose                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `JobRun_one_running_per_job_key` — partial unique index on `("jobName") WHERE "status" = 'running'`                                                    | At most one running run per job, whatever the application does.                           |
| `JobRun_retention_idx` — partial index on `("finishedAt") WHERE "status" <> 'running'`                                                                 | Retention's scan: finished runs, oldest first.                                            |
| `JobSchedule_lease_consistent`                                                                                                                         | Lease owner, expiry and current run are set together or not at all.                       |
| `JobSchedule_name_format`                                                                                                                              | Job names are lower case, digits and dashes (2–63 characters).                            |
| `JobSchedule_last_status`, `JobRun_status`                                                                                                             | Statuses come from a fixed set (CHECK, not an enum, so adding one needs no `ALTER TYPE`). |
| `JobSchedule_fence_nonnegative`, `JobSchedule_failures_nonnegative`, `JobRun_fence_positive`, `JobRun_attempt_positive`, `JobRun_duration_nonnegative` | Counters and durations stay in range.                                                     |
| `JobSchedule_error_code_format`, `JobRun_error_code_format`                                                                                            | Error codes are codes (`^[A-Z0-9_]{1,64}$`), never messages.                              |
| `JobRun_finished_iff_done`                                                                                                                             | A run has `finishedAt` exactly when it is no longer running.                              |
| `JobRun_summary_object`                                                                                                                                | A run's summary is a JSON object.                                                         |
