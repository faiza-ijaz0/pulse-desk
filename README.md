# PulseDesk

**A multi-tenant customer support and SLA management platform.**

[![CI](https://github.com/faiza-ijaz0/pulse-desk/actions/workflows/ci.yml/badge.svg)](https://github.com/faiza-ijaz0/pulse-desk/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js 24](https://img.shields.io/badge/node-24.x-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-15%2B-4169E1?logo=postgresql&logoColor=white)

PulseDesk is a full-stack TypeScript SaaS application for support teams. Each organization
works in an isolated workspace: tickets and customers, service-level agreements with breach
detection and a pausable resolution clock, team and role management, an audit trail, and live
and historical reporting. One installation serves many organizations, and a user can belong to
several of them with a different role in each.

The project is built around the concerns that make multi-tenant SaaS hard: tenant isolation
enforced in code **and** in the database, revocable server-side sessions, a single shared
permission model, transactional writes with explicit lock ordering, background SLA processing,
forward-only migrations with a documented rollout and rollback path, and automated tests at
every layer, run in CI.

> **Status.** The agent-facing workspace described below is implemented and tested end to end
> against PostgreSQL, including the M5–M9 milestones (account self-service, organization
> lifecycle, audit-log viewer, SLA pause and its compatibility gate). Email (M10), real-time
> updates (M11) and a customer portal are **not built** (see [Roadmap](#roadmap)). It is
> deployed on Vercel (web and proxy), Railway (API) and Neon (PostgreSQL); see
> [docs/deployment.md](docs/deployment.md) for the setup and its open items.

## Contents

- [Product overview](#product-overview)
- [Key capabilities](#key-capabilities)
- [Product workflow](#product-workflow)
- [Screenshots](#screenshots)
- [Architecture](#architecture)
- [Technology stack](#technology-stack)
- [Monorepo structure](#monorepo-structure)
- [Authentication and session security](#authentication-and-session-security)
- [Multi-tenancy and authorization](#multi-tenancy-and-authorization)
- [Account and organization lifecycle](#account-and-organization-lifecycle)
- [Tickets and customers](#tickets-and-customers)
- [SLA engine](#sla-engine)
- [Audit logging](#audit-logging)
- [Dashboard and analytics](#dashboard-and-analytics)
- [API](#api)
- [Database, integrity and migrations](#database-integrity-and-migrations)
- [Background processing and graceful shutdown](#background-processing-and-graceful-shutdown)
- [Transactions, concurrency and retries](#transactions-concurrency-and-retries)
- [Security architecture](#security-architecture)
- [Testing](#testing)
- [Continuous integration](#continuous-integration)
- [Local development](#local-development)
- [Environment variables](#environment-variables)
- [Available scripts](#available-scripts)
- [Troubleshooting](#troubleshooting)
- [Engineering decisions and trade-offs](#engineering-decisions-and-trade-offs)
- [Current limitations](#current-limitations)
- [Roadmap](#roadmap)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [License](#license)

## Product overview

### The problem

A support team needs one place to see every customer request, answer it, route it to the right
person, and know which requests are about to miss a promised response or resolution time. For a
SaaS provider, that has to work for many independent organizations at once, without any of them
ever seeing another's data, and with every sensitive change attributable.

### Objectives

| Objective                 | How PulseDesk addresses it                                                                                                                          |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Strict tenant isolation   | Tenant context comes only from the session; repositories are scoped by organization; composite foreign keys make cross-tenant references invalid.   |
| Trustworthy SLA reporting | One pure SLA function serves ticket responses and the breach sweep, and the reporting SQL mirrors it; breaches are recorded once and are permanent. |
| Fair SLA clocks           | The resolution clock pauses while a ticket waits on the customer, behind a gate that makes the change safe to roll out and roll back.               |
| Accountability            | Sensitive changes are written to a per-organization audit log, readable by owners and admins.                                                       |
| Safe concurrent operation | Writes lock rows in a documented order; deadlocks and serialization failures are retried; races are covered by integration tests.                   |
| Verifiable behaviour      | Unit, component, database, API, end-to-end and accessibility tests run in CI on every push and pull request.                                        |

PulseDesk is currently an **agent-side console**: agents record tickets on behalf of customers
and work them in the app. Messages are stored but **not delivered** to customers, and customers
cannot open or reply to tickets themselves yet.

## Key capabilities

All capabilities below are implemented and covered by automated tests.

**Identity and access**

- Sign-up creates an account and an organization (the user becomes its owner, with a default SLA
  policy). Sign-in, sign-out, session restore and switching between organizations.
- Three roles (Owner, Admin, Agent) defined once in `packages/shared` and enforced by the API.
- Invitations for a specific email and role, as single-use expiring links; an existing account
  signs in to accept, a new person signs up from the link.

**Account self-service (M5)**

- Change your name and password; the password change rotates the current session.
- See every active session (browser, IP address, last activity) and sign out one or all others.
- Works even when the user belongs to no organization.

**Organization lifecycle (M6)**

- Any member can leave. Owners can transfer ownership and delete the organization with all of
  its data, re-confirmed with the current password (and, for deletion, the organization's exact
  name). An organization can never be left without an owner.

**Ticketing**

- Per-organization ticket numbers, an inbox filtered by status, priority, assignee, team and tag
  (kept in the URL), cursor pagination and SLA badges.
- Public replies, internal notes, editable properties, and a typed activity timeline that
  distinguishes user and system events.
- Customers (contacts, not users) with search, detail, ticket history and editing.
- Teams and tags with case-insensitive unique names; global search from the command menu.

**SLA management**

- First-response and resolution targets per priority, editable by owners and admins.
- A live SLA state on every ticket, a background breach sweep, and per-organization auto-close
  of solved tickets.
- Resolution clock paused while a ticket is pending (M8), controlled by a compatibility gate (M9).

**Oversight and reporting**

- Audit-log viewer for owners and admins (M7), with category, action, person and date filters.
- A live operational dashboard and historical analytics over ranges of up to a year.

**User interface**

- Responsive app shell with a mobile drawer, light and dark themes, keyboard shortcuts and a
  command palette; loading, empty and error states on every data view; automated WCAG 2.2 AA
  scans in the end-to-end suite.

## Product workflow

```mermaid
flowchart LR
  A["Sign up<br/>organization + owner<br/>+ default SLA policy"] --> B["Invite admins<br/>and agents"]
  B --> C["Create ticket<br/>for a customer"]
  C --> D["Work the ticket<br/>reply · note · assign<br/>change status/priority"]
  D --> E{"Waiting on<br/>the customer?"}
  E -- "PENDING" --> F["Resolution clock<br/>paused"]
  F --> D
  E -- "no" --> G["SOLVED"]
  G -- "quiet period" --> H["CLOSED<br/>by auto-close"]
  G -- "reopened" --> D
  D -. "breach sweep" .-> I["Breach recorded<br/>+ timeline event"]
  D -. "sensitive changes" .-> J["Audit log"]
```

Owners and admins monitor the queue on the dashboard, review trends in analytics, and review
configuration and membership changes in the audit log.

## Screenshots

There are no screenshots in the repository yet. Genuine captures of the running application
will be added; [docs/screenshots/README.md](docs/screenshots/README.md) lists the planned screens
and the capture rules (seed data only, no generated or placeholder images).

## Architecture

```mermaid
flowchart TB
  subgraph Browser["Browser"]
    WEB["apps/web<br/>React 19 SPA<br/>TanStack Query · React Router"]
  end

  subgraph API["apps/api: one Node.js process (Express 5)"]
    MW["Middleware chain<br/>request ID · security headers · proxy secret<br/>CORS · rate limits · Origin check · JSON-only bodies"]
    AUTH["authenticate · requireTenant<br/>requirePermission"]
    MOD["Feature modules<br/>routes → controller → service → repository"]
    JOBS["Background jobs: timers or PostgreSQL leases<br/>SLA breach sweep · auto-close · session cleanup"]
    GATE["Startup action<br/>SLA pause gate"]
  end

  SHARED[["packages/shared<br/>Zod contracts · roles and permissions<br/>ticket lifecycle · SLA rules"]]
  DBPKG[["packages/db<br/>Prisma client · tenant guard<br/>schema · migrations · seed"]]
  PG[("PostgreSQL")]

  WEB -- "same origin: /api/v1/*<br/>HttpOnly session cookie" --> MW
  MW --> AUTH --> MOD
  MOD --> DBPKG
  JOBS --> DBPKG
  GATE --> DBPKG
  DBPKG --> PG
  SHARED -. "validates every response" .- WEB
  SHARED -. "validates every request" .- MOD
```

- **One origin.** In development, Vite proxies `/api` and `/health` to the API. In production,
  Vercel serves the web app and proxies `/api` and `/health` to the API on Railway, adding a
  shared secret the API requires ([docs/deployment.md](docs/deployment.md)).
- **Layered modules.** Every API module has the same layers: routes (path, middleware,
  validation), controller (HTTP mapping), service (business rules, tenant context) and repository
  (Prisma queries, always scoped by organization). Raw SQL is used where Prisma cannot express a
  requirement, such as row locks and aggregate reporting queries.
- **Shared contracts.** Request and response shapes are Zod schemas in `packages/shared`. The
  API validates input with them; the web app validates every response with them, so contract
  drift fails loudly instead of rendering wrong data.
- **No external services.** There is no Redis, message queue, worker process or third-party API.
  Background work runs on timers inside the API process.

Further reading: [docs/architecture/overview.md](docs/architecture/overview.md).

## Technology stack

| Layer          | Technology                                                                                                        |
| -------------- | ----------------------------------------------------------------------------------------------------------------- |
| Frontend       | React 19, TypeScript 6, Vite 8, React Router 8, TanStack Query 5, Tailwind CSS 4, Radix UI, Framer Motion, Lucide |
| Backend        | Node.js 24, Express 5, Zod 4, pino, helmet, express-rate-limit, `@node-rs/argon2`                                 |
| Data           | PostgreSQL (15+; 17 in CI), Prisma ORM 7 with the `@prisma/adapter-pg` driver adapter                             |
| Testing        | Vitest, React Testing Library, Supertest, Playwright, axe-core                                                    |
| Tooling and CI | pnpm 11 workspaces, ESLint 9 (type-aware, jsx-a11y), Prettier, esbuild (API bundle), tsx, GitHub Actions          |

Exact versions are pinned in each workspace's `package.json` and in `pnpm-lock.yaml`.

## Monorepo structure

```text
apps/
  web/            React SPA: app shell, feature pages, design system, API client
  api/            Express API: middleware, auth, feature modules, sweeps, SLA pause gate
packages/
  shared/         Zod contracts, error codes, roles and permissions, ticket lifecycle, SLA rules
  db/             Prisma schema and migrations, client factory with tenant guard, seed, test-DB guard
e2e/              Playwright end-to-end and axe accessibility tests
infra/            SQL used by the optional Docker setup to create the test database
docs/             Architecture, development, testing, deployment and design documentation
.github/          CI workflow
```

Internal packages ship TypeScript source; Vite, tsx and Vitest consume it directly, and the API
production build is bundled with esbuild.

## Authentication and session security

| Control           | Implementation                                                                                                                                                                                                                                                  |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Password hashing  | Argon2id (m = 19 MiB, t = 2, p = 1). Sign-in for an unknown email still performs a hash, so response timing does not reveal which accounts exist.                                                                                                               |
| Sessions          | Opaque and server-side, stored in PostgreSQL. The cookie carries a random 256-bit token; the database stores only its HMAC-SHA-256, so a database leak does not yield usable sessions.                                                                          |
| Lifetimes         | Idle timeout (default 12 hours) and absolute lifetime (default 14 days). Sign-out and revocation take effect on the next request.                                                                                                                               |
| Cookies           | `HttpOnly`, `SameSite=Lax`. Startup validation requires `Secure` for `__Host-`/`__Secure-` names, refuses the placeholder session secret outside development, and in production requires `Secure`, a `__Host-` cookie name, HTTPS origins and the proxy secret. |
| CSRF              | State-changing requests must carry an allowed `Origin`, and request bodies must be JSON.                                                                                                                                                                        |
| Session rotation  | A password change verifies the current password, then in one transaction updates the hash, signs out every other session and replaces the current one. A sign-in racing the change can't keep a session made with the old password.                             |
| Session cleanup   | Sessions ended (revoked, expired or idle) for longer than `SESSION_RETENTION_DAYS` (default 30) are deleted in bounded batches; active sessions never are.                                                                                                      |
| Request IDs       | Always generated by the server; a client's `X-Request-Id` is only logged, separately, as `clientRequestId`.                                                                                                                                                     |
| Audit integrity   | The database refuses edits and deletes of audit entries (except the cascade from deleting their organization); deletions leave an append-only `OrganizationDeletion` record.                                                                                    |
| Re-authentication | Ownership transfer and organization deletion re-verify the current password before taking any lock.                                                                                                                                                             |

**Rate limits** use an in-memory store (correct for a single API instance):

| Limit                                                                | Key                     | Default           |
| -------------------------------------------------------------------- | ----------------------- | ----------------- |
| All `/api` requests                                                  | client IP               | 300 per minute    |
| Failed sign-ins                                                      | client IP **and** email | 10 per 15 minutes |
| Sign-ups; failed invitation-link attempts                            | client IP               | 10 per 15 minutes |
| Account changes (profile, password, ending sessions)                 | client IP **and** user  | 30 per 15 minutes |
| Failed password checks (change, transfer, delete), one shared budget | client IP **and** user  | 10 per 15 minutes |

Password reset (which requires email delivery) and multi-factor authentication are not built.
Details: [docs/architecture/auth-and-sessions.md](docs/architecture/auth-and-sessions.md).

## Multi-tenancy and authorization

PulseDesk uses one database and one schema; every tenant-owned row carries `organizationId`.
Isolation is layered so that a single mistake does not leak data:

1. **Tenant context from the session only.** The active organization is read from the
   validated session, never from a URL, body or header.
2. **Scoped repositories.** Every tenant-scoped repository method requires `organizationId`. In development
   and tests, a Prisma guard also rejects unscoped queries on tenant-owned models (it is disabled
   when `NODE_ENV=production`).
3. **Composite foreign keys.** References between tenant-owned rows include `organizationId`, so
   the database rejects a ticket pointing at another organization's customer, team or tag.
4. **Tests that try to break it.** Integration tests attempt cross-tenant reads, writes and
   references on every tenant-scoped endpoint, and an allow/deny matrix covers the permission
   rules.

Another organization's resources answer **404**, so their existence is not revealed.

**Roles** (the permission map lives in `packages/shared/src/roles.ts`; the UI uses it to hide
what the API would refuse, and the API is always the authority):

| Capability                                                        | Agent     | Admin | Owner |
| ----------------------------------------------------------------- | --------- | ----- | ----- |
| Work tickets: read, reply, assign; update customers; view members | Yes       | Yes   | Yes   |
| Analytics                                                         | Own scope | All   | All   |
| Ticket settings, teams, tags, SLA targets                         |           | Yes   | Yes   |
| Invite, remove and change roles of members (not owners)           |           | Yes   | Yes   |
| Update organization settings; read the audit log                  |           | Yes   | Yes   |
| Transfer ownership; delete the organization; manage owners        |           |       | Yes   |

PostgreSQL row-level security is not implemented; it is planned as an additional layer.
Details: [docs/architecture/data-model.md](docs/architecture/data-model.md).

## Account and organization lifecycle

**Account self-service** (`/account`, M5)

- Rename yourself; the new name appears in every organization you belong to.
- Change your password. The current session is rotated and stays signed in; other sessions are
  kept and listed.
- List active sessions (current one first, then most recently active) and sign out one session
  or all other sessions. Another user's session ID answers 404, exactly like an unknown one.
- The page needs a session but no organization, so a user who has left or deleted their last
  organization can still manage their account.

**Organization lifecycle** (Settings, Danger zone, M6)

| Action             | Who        | Rules                                                                                                                                                                                                           |
| ------------------ | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Leave              | Any member | Same effects as removal: the member's tickets are unassigned with timeline events and the invitations they sent are revoked. The last owner must transfer ownership first; the only member must delete instead. |
| Transfer ownership | Owner      | Target must be an admin or agent of the same organization. The target becomes owner and the caller becomes admin, in one transaction.                                                                           |
| Delete             | Owner      | Requires the current password and the organization's exact name. Locks every dependent row in a fixed order, re-checks under the locks, then cascades. Users and other organizations are untouched.             |

Deletion removes the organization's audit rows with it, so the lasting record of a deletion is a
structured security log entry. The UI warns when the user is about to leave or delete their only
organization.

## Tickets and customers

- An agent creates a ticket for a customer, identified by email (the customer is created or
  reused), with a subject, priority and the customer's first message.
- **Statuses and transitions** are defined once in
  `packages/shared/src/ticket-lifecycle.ts` and used by the API and the sweeps:

```mermaid
stateDiagram-v2
  [*] --> OPEN
  OPEN --> PENDING
  OPEN --> ON_HOLD
  OPEN --> SOLVED
  PENDING --> OPEN
  PENDING --> ON_HOLD
  PENDING --> SOLVED
  ON_HOLD --> OPEN
  ON_HOLD --> PENDING
  ON_HOLD --> SOLVED
  SOLVED --> OPEN: reopened by an agent
  SOLVED --> CLOSED: auto-close (system only)
  CLOSED --> [*]
```

- `PENDING` means waiting on the customer; `ON_HOLD` means waiting on a third party. Solving
  stamps `solvedAt`; reopening clears it. Only the system closes tickets, and closed tickets
  accept no further changes or messages.
- **Priorities:** Low, Normal, High, Urgent. A priority change moves SLA due dates that are
  still open and not yet reached.
- Every change writes a typed timeline event (actor, what changed, from and to), marked `USER`
  or `SYSTEM`. Concurrent edits lock the ticket row, so each change sees fresh state.

## SLA engine

### Targets and states

Each organization has a default SLA policy with first-response and resolution targets per
priority, created at sign-up and edited by owners and admins. Due dates are set at ticket
creation in calendar time. First response is met by the first **public** agent reply;
resolution is met by solving the ticket.

Every ticket response includes its live SLA state, computed by `evaluateSla` in
`packages/shared`. The breach sweep uses the same function, the dashboard and analytics SQL
mirrors it, and the web app only displays the state the API returns:

| State      | Meaning                                                                           |
| ---------- | --------------------------------------------------------------------------------- |
| `on_track` | Target open, more than 25% of its window left                                     |
| `at_risk`  | Target open, 25% of its window or less left                                       |
| `paused`   | Resolution clock stopped while the ticket is `PENDING` (shown as "SLA paused")    |
| `met`      | Clock stopped at or before the due date                                           |
| `breached` | A breach was recorded, or the clock stopped or is still running past the due date |
| `none`     | No SLA target applies                                                             |

A recorded breach is permanent: no later reply, solve, pause or due-date change undoes it.

### Pausing the resolution clock (M8)

- While a ticket is `PENDING`, its resolution clock stands still; the remaining time is frozen
  at the moment the pause began. First response never pauses, and `ON_HOLD` does not pause.
- Leaving `PENDING` adds the pause to the ticket's total and pushes the resolution due date out
  by the same amount, unless the target was already missed when the pause began.
- A priority change recomputes the resolution due date from the new target plus every finished
  pause, so it can neither undo paused time nor rescue a missed target.
- All of this runs inside the ticket write, under the ticket's row lock, so repeated or
  concurrent status changes count a pause exactly once. The state is stored as `slaPausedAt`
  and `slaPausedMs`, guarded by a database CHECK constraint.

### Compatibility gate (M9)

Changing how SLA clocks work on live data is risky: old and new code may run side by side
during a deployment, and a rollback must not leave data that older code cannot handle. Pausing
is therefore controlled by a one-row `SlaPauseGate` (`DORMANT` or `ACTIVE`):

- The gate migration infers its first state from the data and changes no ticket: `ACTIVE` if
  any ticket already carries a pause start, otherwise `DORMANT`.
- The API applies `SLA_PAUSE_GATE_ACTION` (`none`, `activate` or `deactivate`) once at startup,
  before it listens. Both actions are idempotent, lock the ticket table briefly, use the API's
  own clock, and change everything or nothing. If an action fails, the API reads the gate back
  and logs whether the change committed.
- Only a ticket **status** change reads the gate. Priority, assignee, team and tag edits never
  depend on it.
- Rollout is two steps: deploy gate-aware code, then activate. Rolling back to code older than
  M8 requires deactivating the gate first
  ([docs/deployment.md](docs/deployment.md), "Rolling back past the SLA pause").

### Breach detection and auto-close

- The **breach sweep** finds overdue first-response and resolution targets in bounded batches,
  records each breach once (enforced by the database), and writes a `SYSTEM` timeline event. It
  never breaches a paused resolution and is safe to repeat or restart.
- **Auto-close** closes `SOLVED` tickets after a per-organization quiet period (default four
  days, enabled by default for new organizations) and writes a `SYSTEM` timeline event.

Design details: [docs/architecture/data-model.md](docs/architecture/data-model.md) ("Ticket
lifecycle" and "SLA pause gate").

## Audit logging

Sensitive changes write an audit entry (actor, action, target, details, request ID, time) in the
same transaction as the change; a refused invitation acceptance, which changes nothing, is
recorded on its own. The log covers 21 actions in seven categories:

| Category     | Actions                                                 |
| ------------ | ------------------------------------------------------- |
| Organization | created, updated, ownership transferred                 |
| Members      | role changed, removed, left                             |
| Invitations  | created, revoked, accepted, acceptance refused          |
| Teams        | created, renamed, deleted, member added, member removed |
| Tags         | created, updated, deleted                               |
| Customers    | updated                                                 |
| SLA          | policy created, policy updated                          |

The **audit-log viewer** (`/audit-log`, M7) is available to owners and admins. It lists entries
newest first with keyset pagination (up to 100 per page) and filters by category, action, person
and date range, all kept in the URL. Entry details are built from a per-action allowlist, people
and items are shown by their current names, and stored IP addresses and raw metadata are never
returned. Account security events are written to structured logs rather than to an
organization's audit log, because an account belongs to no single organization.

## Dashboard and analytics

- **Live dashboard** (`GET /dashboard`): active tickets, tickets awaiting a first response, SLA
  health with the tickets that need attention, 30-day average first-response and resolution
  times, tickets by status, and workload per agent. Every figure is read from PostgreSQL per
  request; the SLA classification is done in SQL that mirrors `evaluateSla`.
- **Analytics** (`GET /analytics`): trends over any range of up to 366 days, bucketed by day in
  the viewer's time zone. Includes tickets created versus solved and reopened, first-response
  and resolution times (average and median), SLA compliance per target and priority, the current
  status of tickets created in the range, and per-agent solves, replies and first-reply times. Built from stored
  ticket history and the timeline; nothing is pre-aggregated.
- **Scope:** owners and admins see the whole organization; agents see their own tickets and
  activity.

Definitions: [docs/architecture/dashboard.md](docs/architecture/dashboard.md) and
[docs/architecture/analytics.md](docs/architecture/analytics.md).

## API

Application endpoints are served under `/api/v1` and exchange JSON. Health probes are served at
the root.

| Area         | Endpoints                                                                                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Health       | `GET /health` (liveness), `GET /health/ready` (database reachable)                                                                                         |
| Auth         | `POST /auth/register`, `POST /auth/login`, `POST /auth/logout`, `GET /auth/session`, `POST /auth/active-organization`                                      |
| Account      | `PATCH /account/profile`, `POST /account/password`, `GET /account/sessions`, `DELETE /account/sessions/:sessionId`, `POST /account/sessions/revoke-others` |
| Organization | `GET`, `PATCH`, `DELETE /organization`; `POST /organization/leave`, `POST /organization/transfer-ownership`                                                |
| Members      | `GET /members`; `PATCH`, `DELETE /members/:userId`                                                                                                         |
| Invitations  | `GET`, `POST /invitations`; `DELETE /invitations/:invitationId`; `POST /invitations/preview`, `/accept`, `/register`                                       |
| Tickets      | `GET`, `POST /tickets`; `GET`, `PATCH /tickets/:number`; `POST /tickets/:number/messages`                                                                  |
| Customers    | `GET /customers`; `GET`, `PATCH /customers/:customerId`                                                                                                    |
| Teams        | `GET`, `POST /teams`; `PATCH`, `DELETE /teams/:teamId`; `PUT`, `DELETE /teams/:teamId/members/:userId`                                                     |
| Tags         | `GET`, `POST /tags`; `PATCH`, `DELETE /tags/:tagId`                                                                                                        |
| SLA policy   | `GET`, `PUT /sla-policy`                                                                                                                                   |
| Search       | `GET /search`                                                                                                                                              |
| Dashboard    | `GET /dashboard`                                                                                                                                           |
| Analytics    | `GET /analytics`                                                                                                                                           |
| Audit log    | `GET /audit-log`                                                                                                                                           |

### Contracts and errors

- Requests are validated against the shared Zod schemas; unknown fields are rejected where the
  contract is strict, and paginated lists (tickets, customers, audit log) use opaque cursors.
- Errors use RFC 9457 `application/problem+json` with a stable machine-readable `code` (for
  example `VALIDATION_FAILED`, `NOT_FOUND`, `RATE_LIMITED`, `TICKET_CLOSED`), a `requestId` that
  also appears in the logs, and per-field errors for validation failures.
- A database outage answers `503 SERVICE_UNAVAILABLE`. Unexpected errors become a generic `500`;
  stack traces are logged, never returned.

## Database, integrity and migrations

- **Schema:** [`packages/db/prisma/schema.prisma`](packages/db/prisma/schema.prisma). Global
  models are `User` and `Session`; tenant-owned models include memberships, invitations, teams,
  customers, SLA policies and targets, tickets, messages, tags, timeline events and audit
  entries.
- **Integrity in the database.** Constraints that Prisma cannot express are written by hand in
  the migrations: composite tenant foreign keys, partial and case-insensitive unique indexes,
  CHECK constraints (for example, that a pause start exists only on a pending ticket), and a
  single-row gate table. They are documented in
  [docs/architecture/data-model.md](docs/architecture/data-model.md).
- **Migration history** (forward-only, applied in order):

| Migration                                          | Purpose                                                                     |
| -------------------------------------------------- | --------------------------------------------------------------------------- |
| `20261015000000_init`                              | Core schema, composite tenant keys and constraints                          |
| `20261018000000_defer_message_customer_fk`         | Deferrable message-to-customer reference                                    |
| `20261026000000_case_insensitive_team_tag_names`   | Case-insensitive unique team and tag names                                  |
| `20261027000000_sla_breach_markers_and_auto_close` | Permanent breach markers and auto-close settings                            |
| `20261031000000_invitation_lifecycle`              | Invitation lifecycle rules                                                  |
| `20261110000000_sla_pause_while_pending`           | Pause columns and CHECK; starts pauses for tickets already pending (M8)     |
| `20261130000000_sla_pause_gate`                    | Pause gate table, inferred from existing data without changing tickets (M9) |

- **Workflow.** `pnpm db:migrate` creates a migration after a schema change (local only);
  `pnpm db:deploy` applies committed migrations. An applied migration is never edited; changes
  go into a new migration.
- **Releases** apply migrations first, then deploy the API, then the web app. The full procedure,
  including backups and rollback, is in [docs/deployment.md](docs/deployment.md).

## Background processing and graceful shutdown

Three recurring jobs run inside the API process:

| Job              | Default interval | Work                                                                    |
| ---------------- | ---------------- | ----------------------------------------------------------------------- |
| SLA breach sweep | 60 seconds       | Records first-response and resolution breaches in bounded batches       |
| Auto-close sweep | 300 seconds      | Closes quiet `SOLVED` tickets for organizations with auto-close enabled |
| Session cleanup  | 3600 seconds     | Deletes sessions ended more than `SESSION_RETENTION_DAYS` ago           |

- **Two schedulers, same work.** `JOB_SCHEDULER=timer` (the default) runs the jobs on in-process
  timers. `JOB_SCHEDULER=durable` runs them under **PostgreSQL leases** (`JobSchedule` /
  `JobRun` tables, no Redis): one instance runs a job at a time, the schedule survives restarts,
  failures back off, a crashed run is recovered when its lease expires, and every run is recorded.
  If the tables are missing or don't match, durable mode falls back to the timers **visibly**
  (`job.scheduler_fallback` with a reason code) instead of failing.
- **Database time.** The SLA and auto-close sweeps judge deadlines against PostgreSQL's clock,
  so instances never disagree about what is due.
- **Safe to repeat.** Each ticket is processed in its own row-locked, conditional transaction, so
  a repeated or overlapping run never records a breach or a closure twice.
- An interval of `0` disables a job; all are always disabled under `NODE_ENV=test`.
- **Shutdown.** On `SIGTERM` or `SIGINT` the jobs stop starting work at once; in parallel the
  HTTP server drains (up to `SHUTDOWN_TIMEOUT_MS`) and a running job finishes its current ticket
  (within `SHUTDOWN_TIMEOUT_MS − 2 s`), then the database connection closes. A backstop exits at
  `SHUTDOWN_TIMEOUT_MS + 5 s`. The platform may kill the process sooner; in durable mode, lease
  expiry then recovers the job.
- **Status.** `GET /api/v1/ops/jobs` reports modes, last outcomes and 24-hour run counts to the
  operators listed in `OPS_USER_IDS` (a 404 for everyone else).

Details: [docs/architecture/background-jobs.md](docs/architecture/background-jobs.md) and
[docs/architecture/overview.md](docs/architecture/overview.md#background-jobs-and-graceful-shutdown).

## Transactions, concurrency and retries

- **Lock ordering.** Writers lock rows in a documented order (for example, referenced rows
  before the ticket row, memberships before the organization row) so that concurrent writes
  serialize instead of deadlocking. Organization deletion locks every dependent row, table by
  table in key order, before deleting.
- **Re-checks under lock.** Decisions such as "is this still the last owner?" or "is the
  password still the one just verified?" are re-evaluated after the locks are held.
- **Bounded retries.** A transaction aborted by a deadlock or serialization failure, or by a
  foreign key raced by a concurrent delete, is re-run from scratch up to three times. Prisma
  reports a database error inside a raw query (such as a `SELECT … FOR UPDATE` row lock) as
  `P2010`; only the PostgreSQL codes `40P01` (deadlock) and `40001` (serialization failure) are
  retried in that case, and every other error is rethrown at once.
- **Race tests.** Integration tests run concurrent requests against real PostgreSQL (for
  example, deletion while tickets are created and members removed) and assert that no request
  returns a 500 and that no partial state remains.

Details: [docs/architecture/data-model.md](docs/architecture/data-model.md) ("Concurrency").

## Security architecture

- **Transport and headers.** The API sets a strict CSP (`default-src 'none'`) and related
  headers on every response and marks responses non-cacheable. The web app's intended
  deployment configuration adds a same-origin CSP, HSTS and cross-origin isolation headers
  ([docs/deployment.md](docs/deployment.md#spa-security-headers-web)).
- **Proxy secret.** When `PROXY_SHARED_SECRET` is set (required in production), the API answers
  only requests that carry it, except the liveness probe `GET /health`.
- **Input handling.** All input is validated with Zod; request bodies are limited to 100 KB of
  JSON; the configuration is validated at startup and invalid variables are reported by name,
  never by value.
- **Secrets in logs.** Cookies, authorization headers, the proxy secret and token fields are
  redacted from structured logs.
- **Invitations.** Tokens are 256-bit and travel in the URL fragment, which browsers do not send
  to servers, so they never appear in request logs. They are stored only as an HMAC, expire after
  seven days and can be used once.

**Limitations:** rate limits are per process; there is no MFA, password reset, PostgreSQL
row-level security or external security review. Report vulnerabilities privately as described
in [SECURITY.md](SECURITY.md).

## Testing

| Layer                        | Scope                                                                                                                                               | Command                                             |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Unit and component           | Shared rules, services with in-memory repositories, middleware, React components (Vitest, Testing Library, jsdom)                                   | `pnpm test`                                         |
| Database integration         | Constraints, migrations upgrading existing data, seed behaviour, SLA pause gate inference (real PostgreSQL)                                         | `pnpm --filter @pulsedesk/db run test:integration`  |
| API integration              | Endpoints through the full app: authorization matrix, tenant isolation, concurrency races, SLA sweeps, gate activation (Supertest, real PostgreSQL) | `pnpm --filter @pulsedesk/api run test:integration` |
| End to end and accessibility | Production builds of the web app and API in Chromium, with axe WCAG 2.2 AA scans in light and dark themes (Playwright)                              | `pnpm test:e2e`                                     |
| Static checks                | Formatting, linting with zero warnings, type checking, production builds                                                                            | `pnpm check`                                        |

`pnpm test:integration` runs both integration suites.

**The test database is separate and disposable.** Integration suites **wipe and re-migrate**
`TEST_DATABASE_URL` on every run. Before anything connects, a guard refuses any target that is
not a local database named exactly `pulsedesk_test`, or that matches `DATABASE_URL`. End-to-end
tests use the same database without wiping it: they apply pending migrations, start the API on
port 4100 and the web preview on port 4173, and never reuse a server already running on those
ports.

```bash
pnpm check                                   # format, lint, typecheck, unit tests, builds
pnpm test:integration                        # requires PostgreSQL and TEST_DATABASE_URL
pnpm --filter @pulsedesk/e2e run install-browsers   # first time only
pnpm build && pnpm test:e2e                  # end to end against production builds
```

More detail: [docs/testing.md](docs/testing.md).

## Continuous integration

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every push to `main` and every
pull request:

1. **verify**: install with a frozen lockfile, format check, lint, typecheck, unit tests,
   database and API integration tests against a PostgreSQL 18 service container, then
   `db:deploy` and `db:seed` (twice, to prove the seed is repeatable) on a separate application
   database, and the production builds.
2. **e2e**: after `verify` succeeds, installs Chromium, builds the apps and runs the Playwright
   suite against its own disposable PostgreSQL 18 container. The Playwright report is uploaded
   when the job fails.

## Local development

The steps below work on Windows, macOS and Linux. Docker and WSL are not required.

### Prerequisites

| Tool       | Version     | Notes                                                  |
| ---------- | ----------- | ------------------------------------------------------ |
| Node.js    | 24.x        | Pinned in `.nvmrc`; `package.json` requires `>=24 <25` |
| pnpm       | 11.x        | Pinned via `packageManager`; enable it with Corepack   |
| PostgreSQL | 15 or newer | Native install, or the optional Docker Compose service |

### 1. Install dependencies

```bash
corepack enable                   # makes the pinned pnpm version available
pnpm install                      # also generates the Prisma client
```

### 2. Create the environment file

```bash
cp .env.example .env              # PowerShell: Copy-Item .env.example .env
```

`.env` is git-ignored. Replace `SESSION_SECRET` with your own random value of at least 32
characters, and adjust the database URLs if your PostgreSQL setup differs.

### 3. Create the databases

As the PostgreSQL superuser (for example `psql -U postgres -h localhost`):

```sql
CREATE ROLE pulsedesk LOGIN CREATEDB PASSWORD 'pulsedesk_dev_password';
CREATE DATABASE pulsedesk      OWNER pulsedesk;
CREATE DATABASE pulsedesk_test OWNER pulsedesk;
```

The password is a local placeholder that matches `.env.example`; use your own if the server is
reachable by others. `CREATEDB` allows `prisma migrate dev` to create its temporary shadow
database. Alternatively, with Docker, `pnpm services:up` starts PostgreSQL 17 with the same
credentials and creates both databases.

### 4. Migrate and seed the development database

```bash
pnpm db:deploy                    # apply committed migrations to DATABASE_URL
pnpm db:seed                      # two demo organizations; safe to re-run
```

The seed refuses to run with `NODE_ENV=production`. It creates the fictional organizations
Brightwave Energy and Kestrel Outfitters; every seeded user has the development-only password
`pulsedesk-dev-password`. Sign in as `maya@brightwave.test` (owner), or as
`riley@pulsedesk.test`, who belongs to both organizations with different roles. The full list of
seeded accounts is in [docs/development.md](docs/development.md#seed-data).

### 5. Run the applications

```bash
pnpm dev                          # web: http://localhost:5173  API: http://127.0.0.1:4000
```

Vite proxies `/api` and `/health` to the API, so the browser talks to a single origin. You can
also create a new organization at `/signup`.

### 6. Build and test

```bash
pnpm check                        # quality gate without databases or browsers
pnpm test:integration             # wipes and re-migrates pulsedesk_test
pnpm build && pnpm test:e2e       # end to end
```

## Environment variables

[`.env.example`](.env.example) documents every variable, marks each one **[used]** or
**[reserved]**, and contains only local placeholders. The API validates its configuration with
Zod at startup.

| Variable                                                        | Default                            | Purpose                                                                   |
| --------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------- |
| `DATABASE_URL`                                                  | required                           | Development database (API, migrations, seed)                              |
| `TEST_DATABASE_URL`                                             | required for tests                 | Disposable test database; must be local and named `pulsedesk_test`        |
| `SESSION_SECRET`                                                | required (32+ characters)          | Key for HMAC of session and invitation tokens                             |
| `WEB_ORIGIN`                                                    | required                           | Allowed browser origin(s) for CORS and the Origin check                   |
| `NODE_ENV`, `LOG_LEVEL`, `APP_VERSION`                          | `development`, `info`, `0.0.0-dev` | Runtime mode, log verbosity, version reported by `/health`                |
| `API_HOST`, `API_PORT`                                          | `127.0.0.1`, `4000`                | API listen address                                                        |
| `TRUST_PROXY_HOPS`                                              | `0`                                | Reverse proxies in front of the API (client IP resolution)                |
| `PROXY_SHARED_SECRET`                                           | unset (required in production)     | Secret the reverse proxy adds to every forwarded request                  |
| `SESSION_COOKIE_NAME`, `SESSION_COOKIE_SECURE`                  | `pd_sid`, `false`                  | Cookie name and `Secure` flag (`__Host-` names require `Secure`)          |
| `SESSION_IDLE_TIMEOUT_MINUTES`, `SESSION_ABSOLUTE_TIMEOUT_DAYS` | `720`, `14`                        | Session idle timeout and absolute lifetime                                |
| `RATE_LIMIT_GLOBAL_PER_MINUTE`                                  | `300`                              | Requests per minute per client IP                                         |
| `RATE_LIMIT_AUTH_PER_15_MINUTES`                                | `10`                               | Failed sign-ins and password checks, sign-ups, failed invitation attempts |
| `RATE_LIMIT_ACCOUNT_PER_15_MINUTES`                             | `30`                               | Account changes per user and per IP                                       |
| `SHUTDOWN_TIMEOUT_MS`                                           | `10000`                            | Time allowed for in-flight requests during shutdown                       |
| `SLA_SWEEP_INTERVAL_SECONDS`, `SLA_SWEEP_BATCH_SIZE`            | `60`, `100`                        | Breach sweep interval (`0` disables) and batch size                       |
| `AUTO_CLOSE_SWEEP_INTERVAL_SECONDS`, `AUTO_CLOSE_BATCH_SIZE`    | `300`, `100`                       | Auto-close sweep interval (`0` disables) and batch size                   |
| `SLA_PAUSE_GATE_ACTION`                                         | `none`                             | `activate` or `deactivate` the SLA pause gate once at startup             |
| `REDIS_URL`                                                     | not read                           | Reserved for the planned Redis integration                                |

Never commit `.env` or real secrets. Production rules (HTTPS origins, `__Host-` cookie, proxy
secret) are described in [docs/deployment.md](docs/deployment.md).

## Available scripts

All scripts run from the repository root.

| Script                               | Purpose                                                                 |
| ------------------------------------ | ----------------------------------------------------------------------- |
| `pnpm dev` / `dev:web` / `dev:api`   | Run the web app and API together, or one of them                        |
| `pnpm check`                         | Quality gate: format check, lint, typecheck, unit tests, builds         |
| `pnpm format` / `format:check`       | Prettier write / verify                                                 |
| `pnpm lint` / `lint:fix`             | ESLint with zero warnings allowed                                       |
| `pnpm typecheck`                     | `tsc --noEmit` in every workspace (regenerates the Prisma client first) |
| `pnpm test`                          | Unit and component tests                                                |
| `pnpm test:integration`              | Database and API integration tests (wipes `TEST_DATABASE_URL`)          |
| `pnpm test:e2e`                      | Playwright end-to-end and accessibility tests (run `pnpm build` first)  |
| `pnpm build`                         | Production builds (`apps/api/dist`, `apps/web/dist`)                    |
| `pnpm db:generate`                   | Regenerate the Prisma client                                            |
| `pnpm db:migrate`                    | `prisma migrate dev`: create a migration after editing the schema       |
| `pnpm db:deploy`                     | `prisma migrate deploy`: apply committed migrations                     |
| `pnpm db:seed`                       | Load demo data                                                          |
| `pnpm db:studio`                     | Prisma Studio                                                           |
| `pnpm services:up` / `services:down` | Optional Docker PostgreSQL                                              |

Run a script in one workspace with `pnpm --filter <package> <script>`, for example
`pnpm --filter @pulsedesk/api test`.

## Troubleshooting

| Symptom                                                        | Cause and fix                                                                                                                                                   |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in shows "PulseDesk is temporarily unavailable" (API 503) | The API cannot reach PostgreSQL. Check that the server is running and that the role and databases exist; `curl http://127.0.0.1:4000/health/ready` confirms it. |
| The API refuses to start with "invalid configuration"          | A variable failed validation; the message names it. Compare `.env` with `.env.example`.                                                                         |
| `pnpm test:integration` refuses to run                         | The test-database guard rejected `TEST_DATABASE_URL`: it must point to a local database named exactly `pulsedesk_test`, different from `DATABASE_URL`.          |
| `pnpm test:e2e` reports a port "already used"                  | Another process listens on 4100 or 4173. The suite never reuses existing servers; stop the other process.                                                       |
| `prisma migrate diff` prints nothing                           | Prisma 7 needs a datasource even for offline diffs; set `DATABASE_URL`.                                                                                         |
| pnpm adds `minimumReleaseAgeExclude` entries                   | pnpm 11 refuses packages published within the last day. Do not commit bypasses; pin the previous release.                                                       |
| Windows: line endings or Ctrl+C                                | `.gitattributes` enforces LF. Graceful shutdown responds to Ctrl+C in a terminal; Windows console apps receive no `SIGTERM`.                                    |

More: [docs/development.md](docs/development.md#troubleshooting).

## Engineering decisions and trade-offs

| Decision                                                       | Alternatives considered               | Rationale                                                                                                                                     |
| -------------------------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Opaque server-side sessions in PostgreSQL                      | JWT cookies, Redis sessions           | Immediate revocation and a simple model; PostgreSQL is already the source of truth.                                                           |
| Shared schema with `organizationId` and composite foreign keys | Schema or database per tenant         | Operationally simple and compatible with Prisma migrations, while the database still rejects cross-tenant references.                         |
| Row-level security deferred                                    | RLS from the start                    | RLS with Prisma requires per-transaction session settings; planned as defense in depth once the repository layer is stable.                   |
| Background work inside the API process                         | A separate worker and queue           | Avoids premature infrastructure; correct for one instance. A worker becomes worthwhile once queues exist.                                     |
| Same-origin deployment behind a proxy                          | Separate API domain with CORS         | First-party cookies with `SameSite=Lax` and no credentialed CORS.                                                                             |
| RFC 9457 problem details                                       | Ad hoc error bodies                   | A standard, self-describing shape that carries a stable `code` and the `requestId`.                                                           |
| Liveness-only `/health`                                        | Health check that pings the database  | A database outage must not cause orchestrators to restart healthy processes; readiness is a separate endpoint.                                |
| In-memory rate limits                                          | Redis store immediately               | Correct for a single instance and keeps Redis optional; must change before running several instances.                                         |
| SLA pause behind a gate                                        | Rewriting the applied pause migration | Applied migrations stay byte-for-byte; the gate makes rollout and rollback explicit and keeps old and new code from writing conflicting data. |
| Prisma 7 stable, TypeScript 6, ESLint 9                        | Latest majors and release candidates  | Pinned to stable lines that the lint toolchain supports.                                                                                      |

The full decision log is in [docs/architecture/overview.md](docs/architecture/overview.md).

## Current limitations

- **No email.** Invitations are shared as links copied by the inviter; there is no password
  reset, email intake or reply delivery.
- **No real-time updates.** The dashboard refreshes every minute; other views show changes made
  by other users only when their data is fetched again.
- **Single-instance assumptions.** Rate limits are in memory and the sweeps run in the API
  process; clock skew between overlapping instances limits the precision of pause credit.
- **No customer self-service.** Customers cannot open or reply to tickets.
- **Calendar-time SLAs.** There are no business-hours calendars, and an organization has one
  default policy.
- **No MFA or row-level security.**
- **Client IPs unverified in production.** The proxy hop count (`TRUST_PROXY_HOPS`) has not been
  measured on the live chain, so per-IP rate limits and logged IPs may reflect a proxy
  ([docs/deployment.md](docs/deployment.md), "Client IPs and `TRUST_PROXY_HOPS`").
- **In-process jobs.** The SLA sweep, auto-close and session cleanup run on timers inside the
  API; they keep the database awake (a cost on usage-billed plans) and pause when the API is down.
- **No screenshots yet.**

## Roadmap

**Implemented**

- Core platform: authentication, multi-tenancy, roles, invitations, tickets, customers, teams,
  tags, search, SLA policies, breach detection, auto-close, live dashboard and analytics.
- M5 account self-service: profile, password change, session management.
- M6 organization lifecycle: leave, ownership transfer, deletion.
- M7 audit-log viewer.
- M8 SLA pause while pending.
- M9 SLA pause compatibility gate.

**Planned (not built)**

- **M10, email integration:** invitation and password-reset emails, customer email intake and
  reply delivery.
- **M11, real-time and Redis:** live updates in the browser, and Redis for shared rate limits and
  background job queues.
- **SLA:** business-hours calendars, multiple policies, breach notifications.
- **Analytics:** period-over-period comparisons, business-hours time, CSV export, and
  attributes as they were at the time (replayed from the timeline).
- **Security:** multi-factor authentication and PostgreSQL row-level security.
- **Customer portal** for customers to open and follow their own tickets.
- **Operations:** measure the production proxy hop count, and genuine screenshots.

## Documentation

| Document                                                              | Contents                                                                            |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [Architecture overview](docs/architecture/overview.md)                | Layering, cross-cutting concerns, background jobs, decision log                     |
| [Data model and tenancy](docs/architecture/data-model.md)             | Entities, ticket lifecycle, SLA clocks and gate, isolation, concurrency             |
| [Authentication and sessions](docs/architecture/auth-and-sessions.md) | Session lifecycle, cookies, CSRF, RBAC, account, invitations, abuse limits          |
| [Live dashboard](docs/architecture/dashboard.md)                      | Metric definitions, scope, queries                                                  |
| [Analytics](docs/architecture/analytics.md)                           | Metric definitions, buckets, scope, queries                                         |
| [Development guide](docs/development.md)                              | Setup, seed data, commands, troubleshooting                                         |
| [Testing strategy](docs/testing.md)                                   | Test layers, suites, test database lifecycle, CI                                    |
| [Deployment](docs/deployment.md)                                      | Vercel + Railway + Neon setup, migrations, release order, background jobs, rollback |
| [Dependency security](docs/security/dependencies.md)                  | Audit policy, overrides and accepted advisories                                     |
| [Coding conventions](docs/conventions.md)                             | TypeScript, naming, API design, layering, Git workflow                              |
| [Design system](docs/design-system.md)                                | Tokens, components, layout, motion, accessibility                                   |

## Contributing

Contributions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, the required checks,
commit conventions and pull-request expectations. Please report security issues privately as
described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 [faiza-ijaz0](https://github.com/faiza-ijaz0)
