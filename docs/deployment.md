# Deployment

PulseDesk runs on **Vercel** (the web app and a same-origin reverse proxy), **Railway** (one
Node API instance) and **Neon** (PostgreSQL). This guide describes that setup, how to release to
it, and how to verify and roll back.

> **Status (as of the Phase 1B audit, 2026-12-05):**
>
> - **Deployed:** the web app on Vercel, proxying `/api/*` and `/health*` to the API on Railway,
>   which uses the Neon project `pulsedesk-portfolio` (branch `production`).
> - **Migrations:** `migrate status` against Neon reported **7 of 7 migrations applied, none
>   pending** (up to `20261130000000_sla_pause_gate`). Releases after that audit that add
>   migrations (e.g. `20261205000000_audit_integrity`) must be applied with Step 2 first. Always
>   check `migrate:status` rather than relying on this note.
> - **Railway settings confirmed by the operator:** `TRUST_PROXY_HOPS=1` and
>   `SLA_PAUSE_GATE_ACTION=none`.
> - **Not verified:** that `TRUST_PROXY_HOPS=1` matches the real proxy chain. Production evidence
>   suggests it does **not** (see "Client IPs and `TRUST_PROXY_HOPS`", an open operational item).

## Architecture

```
Browser ──HTTPS──▶ Vercel (static SPA + reverse proxy) ──HTTPS + secret header──▶ Railway (one Node API instance) ──TLS──▶ Neon PostgreSQL
                    │                                                               │
                    ├─ /assets/*, /index.html … served from apps/web/dist           └─ GET /health public (Railway's health check)
                    └─ /api/*, /health, /health/ready proxied to Railway                everything else requires the secret header
```

- **One origin for the browser.** The browser only ever talks to the Vercel domain. Vercel
  forwards `/api/*`, `/health` and `/health/ready` to Railway. That keeps the `__Host-`
  session cookie first-party, lets `SameSite=Lax` work, and avoids credentialed CORS
  (overview D6).
- **The API only answers the proxy.** Vercel adds `X-PulseDesk-Proxy-Secret` to every
  proxied request. The API rejects any request without the correct value with a generic
  `403`, except `GET /health`. So the API's public Railway hostname can't be used to bypass
  Vercel.
- **Exactly one API instance.** Rate limits use an in-memory store, so they only hold with a
  single instance (no Redis; overview D12). The SLA breach sweep, the auto-close sweep and the
  session cleanup run inside the API process: on timers by default, or under PostgreSQL leases
  with `JOB_SCHEDULER=durable`, where one instance runs each job at a time. Either way they stay
  correct with more instances (row locks, `SKIP LOCKED`). See "Background jobs".

## Configuration in the repository

### `apps/web/vercel.json`

| Key           | What it does                                                                                                                                                                                                                                                                |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `routes[0]`   | Matches `^/(api(?:/.*)?\|health\|health/ready)$` and proxies it to `${PULSEDESK_API_ORIGIN}/$1`. A `request.headers` **`set`** transform writes `x-pulsedesk-proxy-secret: ${PROXY_SHARED_SECRET}`. `x-vercel-enable-rewrite-caching: 0` opts the route out of CDN caching. |
| `rewrites`    | SPA fallback: every other path that isn't a static file → `/index.html` (unchanged).                                                                                                                                                                                        |
| `headers`     | Immutable caching for hashed `/assets/*`, plus the SPA security headers on every static/SPA response: Content-Security-Policy, HSTS, COOP, CORP, `nosniff`, `DENY` framing, a referrer policy and a permissions policy ([below](#spa-security-headers-web)).                |
| build install | `npx --yes pnpm@11.21.0 install --frozen-lockfile` / `run build` → `dist/` (unchanged).                                                                                                                                                                                     |

Why `routes` and not `rewrites`: Vercel's `rewrites` can't modify request headers. Their
`transforms` accept only `request.path`. Header transforms exist only on `routes`. Vercel
supports mixing `routes` with `rewrites`/`headers`. User `routes` are evaluated **first**,
then `headers`, then the filesystem, then `rewrites`. So API paths never reach the SPA
fallback, and static assets and the SPA keep their previous behaviour. Both values are
expanded **at request time** from the project's environment variables (the `env` arrays),
so neither the Railway hostname nor the secret is in Git.

How this was checked (no Vercel account was used): the file validates against
`https://openapi.vercel.sh/vercel.json`. It was compiled with Vercel's
`@vercel/routing-utils` 6.6.0 (`getTransformedRoutes`, the same merge the platform performs),
and the expected order was confirmed: proxy route → header routes → filesystem → SPA fallback.
A negative control (a header transform on `rewrites`) fails validation. That is a static
check. Only a real deployment proves the behaviour, which is why the verification section
below exists.

### SPA security headers (web)

These are the headers for the **web app**: `index.html`, `/assets/*` and the other static
files Vercel serves. The **API** sets its own headers with `helmet` (`apps/api/src/http/middleware/security.ts`:
`default-src 'none'`, `frame-ancestors 'none'`, `Cache-Control: no-store`), and they are
unchanged. The proxy route is matched before the `headers` rule, so API responses never get the
SPA's headers.

| Header                         | Value                                      | Protects against                                                                                              |
| ------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `Content-Security-Policy`      | see below                                  | Cross-site scripting: injected markup can't run scripts, load resources from other origins or exfiltrate data |
| `Strict-Transport-Security`    | `max-age=63072000` (2 years)               | Protocol downgrade and cookie theft over plain HTTP after the first visit                                     |
| `Cross-Origin-Opener-Policy`   | `same-origin`                              | Other windows keeping a handle to PulseDesk (`window.opener`), cross-window leaks such as XS-Leaks            |
| `Cross-Origin-Resource-Policy` | `same-origin`                              | Other sites embedding PulseDesk's scripts, styles or fonts                                                    |
| `X-Content-Type-Options`       | `nosniff`                                  | MIME sniffing turning a non-script response into a script                                                     |
| `X-Frame-Options`              | `DENY`                                     | Clickjacking in browsers older than CSP `frame-ancestors` (both say "never frame")                            |
| `Referrer-Policy`              | `strict-origin-when-cross-origin`          | Full URLs (paths, query strings) leaking to other sites                                                       |
| `Permissions-Policy`           | `camera=(), microphone=(), geolocation=()` | Any page or injected script asking for camera, microphone or location                                         |

**Content-Security-Policy**, one directive per line:

```
default-src 'self'
script-src 'self' 'sha256-2xnBknYKUnkGkxKiv7su3rt2iWjgoeIZEhX/pdy1saA='
style-src 'self' 'unsafe-inline'
img-src 'self'
font-src 'self'
connect-src 'self'
object-src 'none'
base-uri 'none'
form-action 'self'
frame-ancestors 'none'
```

Every directive allows only PulseDesk's own origin. The app needs nothing else: fonts are
self-hosted (`@fontsource-variable/geist`), icons are inline SVG, there are no images from other
hosts, and the API is same-origin (`/api` through the proxy). No directive uses a wildcard,
`http(s):`, `data:` or `blob:`, and nothing allows `'unsafe-eval'`.

Deliberate exceptions:

- **`script-src` hash:** `index.html` has one inline script that applies the saved theme before
  first paint, which avoids a light→dark flash. It is allowed by its SHA-256 hash, not by
  `'unsafe-inline'`. Vite copies it byte for byte, and `.gitattributes` forces LF line endings,
  so the hash is the same in every checkout. **If you edit that script, update the hash**:
  `apps/web/src/security-headers.test.ts` recomputes it from `index.html` and fails until you do.
- **`style-src 'unsafe-inline'`:** Radix's modal scroll lock (`react-remove-scroll-bar`, used by
  dialogs, sheets and menus) inserts a `<style>` element whose content contains the measured
  scrollbar width. A hash can't match changing content, and a nonce needs a per-response value
  that static hosting can't produce. Under a strict `style-src` the browser blocked it, and the
  page behind an open dialog kept scrolling. Scripts stay hash-only, and `img-src`/`font-src`
  `'self'` block the usual way injected CSS leaks data (loading `url(…)` from an attacker's
  server).
- **Zod runs `jitless`** (`apps/web/src/lib/zod-csp.ts`). Zod's JIT compiles parsers with
  `new Function`, which this CSP blocks, so it can't run anyway. Without the flag, Zod still
  probes for it once, and the browser reports that probe as a violation on every page load. The
  flag must be set before any schema is created, so the production build keeps that module in
  Zod's own `data` chunk (`vite.config.ts`).

Not used, on purpose:

- **`upgrade-insecure-requests`:** every resource is same-origin, and HSTS already keeps the
  site on HTTPS. It would add nothing, and it would break serving the same policy over plain
  HTTP from `vite preview` locally.
- **HSTS `includeSubDomains` and `preload`:** they commit every subdomain of the production
  domain to HTTPS, and preloading is hard to undo. Add them only once the final domain is known
  and every subdomain is verified to serve HTTPS. Browsers ignore HSTS on plain-HTTP responses,
  so it has no effect locally.
- **`Cross-Origin-Embedder-Policy`:** nothing needs cross-origin isolation, and it could block
  future third-party resources for no benefit.

Hosting assumptions and limitations:

- The headers are static, so the CSP can't use nonces. That is why the inline exceptions above
  are a hash and `'unsafe-inline'` styles.
- `vite preview` serves the same rule (`productionSecurityHeaders()` in `vite.config.ts` reads
  `vercel.json`), so `pnpm build` + preview and the E2E suite run the app under the production
  policy. On proxied `/api` and `/health` responses there, the API's own headers replace the
  preview's, as they would come from Railway. The **dev server** (`pnpm dev`) doesn't send the
  policy: Vite's hot reload needs an inline script and a WebSocket that it blocks.
- Vercel may add its own `Strict-Transport-Security` to responses on its domains. After the
  first deployment, check that each response carries **exactly one** HSTS header (check 11).
- There is no CSP reporting endpoint (`report-to`), so violations in users' browsers aren't
  collected. Add one if a reporting service is introduced.

### Proxy secret enforcement (API)

- `PROXY_SHARED_SECRET` is **required when `NODE_ENV=production`**. The API refuses to start
  without it. It must be ≥ 32 characters of `[A-Za-z0-9_-]` and different from
  `SESSION_SECRET`. The character rule also rejects an unexpanded `$PROXY_SHARED_SECRET`,
  which is what Vercel forwards if the variable is missing (it leaves unknown `$VAR`s
  literal).
- `apps/api/src/http/middleware/proxy-secret.ts` hashes the supplied and expected values with
  SHA-256 and compares them with `crypto.timingSafeEqual`. A missing, wrong, truncated,
  extended or duplicated header gets `403 {"code":"FORBIDDEN","title":"Forbidden"}`. The
  response has no detail and doesn't name the header.
- Middleware order (`apps/api/src/app.ts`): request ID → security headers →
  `Cache-Control: no-store` → **`GET /health` (public)** → **proxy secret check** → CORS →
  global rate limit → `/health/ready` → CSRF origin check → JSON body → `/api/v1` routes → 404. Everything after the check is covered, including readiness, CORS preflight, every
  feature route and unknown paths. `test/proxy-secret.test.ts` walks the real router's route
  table so a new route can't be missed.
- Direct requests are rejected **before** the rate limiter, so traffic that bypasses Vercel
  can't spend real visitors' rate-limit budgets.
- The header is redacted from logs (`[REDACTED]`), whether its value is right or wrong.
  Every API response, including 403s and 404s, is `Cache-Control: no-store`. Vercel's CDN
  honours upstream `Cache-Control` on external rewrites for projects created after
  2026-04-06.
- **Development and tests:** when `PROXY_SHARED_SECRET` is unset, the check isn't mounted.
  That is only possible outside production, where the env schema requires the secret. If
  you set it locally, the Vite dev/preview proxy sends it (Node side only). The E2E suite
  runs with enforcement **on**.
- The secret is never a `VITE_*` variable, so it can't reach the browser bundle.

### Retries and cold starts (web)

`apps/web/src/lib/retry.ts` is the QueryClient default for **queries** (GETs, e.g.
session restoration and `/health`):

- **Retried:** network failures, `502`/`503`/`504` (from a gateway or the API's own
  database-outage `503`), and a non-JSON `2xx` page served where the API should be (a host
  interstitial).
- **Never retried:** `400`, `401` (= signed out), `403` (including a missing proxy
  secret), `404`, `409`, `429`, `500`, validation errors, contract mismatches, and
  cancelled requests.
- **Schedule:** up to 6 retries. Each wait is between half and all of
  `min(15 s, 1 s × 2ⁿ)` (exponential backoff with jitter). That is at most 45 s of waiting
  on top of the requests themselves.
- **Cancellation:** retries stop when the query is cancelled or its component unmounts
  (TanStack Query aborts the request's `AbortSignal`). Every component asking for the
  session shares one in-flight request.
- **Mutations are never retried** (sign-up, sign-in, sign-out, organization switch). A
  repeated sign-in could double-count against the rate limit. If one fails with a gateway
  error, the form says _"PulseDesk is starting up or briefly unavailable"_ and the user
  submits again.
- **UI:**
  - While retrying, the app shows _"Connecting to PulseDesk… The server may be starting up
    after a period of inactivity. This can take up to a minute."_ as a polite live region.
    It appears on the session screen and the sign-in page, and the sidebar shows
    _Reconnecting…_.
  - When the browser is offline, the app says so and waits for the connection to return.
  - After the retries are used up, it shows _"PulseDesk isn't responding"_ with a **Try
    again** button.
  - _"The PulseDesk API is unreachable / no API connected"_ appears only for a permanent
    answer: a non-API 404 on a deployment with no API attached.

## Before you start: secrets

Generate **independent** values. Never reuse one value for two purposes, and never reuse
development or test values. Run this once per secret, on your own machine:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

| Secret                | Stored in                                                            |
| --------------------- | -------------------------------------------------------------------- |
| `SESSION_SECRET`      | Railway only                                                         |
| `PROXY_SHARED_SECRET` | Railway **and** Vercel (same value in both, nowhere else)            |
| `DATABASE_URL`        | Railway only (plus your shell, temporarily, when you run migrations) |

Paste them directly into the provider dashboards. Don't put them in `.env`, `.env.example`,
`vercel.json`, the README, commit messages, issue trackers or chat. Don't prefix any of
them with `VITE_`.

## Before a release: local verification

Run these from a clean checkout of the commit you'll release, one after another (not in
parallel), and release only if all pass:

- [ ] `git status` is clean and `HEAD` is the intended release commit.
- [ ] `pnpm check`: format, lint, typecheck, unit tests and production builds.
- [ ] `pnpm test:integration` against the local, disposable `pulsedesk_test` database.
- [ ] `pnpm build && pnpm test:e2e`.
- [ ] CI is green for that commit on GitHub.
- [ ] Every new migration has been reviewed: additive, safe for the running API, and with its
      rollback described in its header comment.

## Step 1: Neon PostgreSQL

> **Done.** The production database exists (project `pulsedesk-portfolio`, branch
> `production`). These steps are kept for reference, e.g. if it ever has to be recreated.

1. Create a Neon project and database (PostgreSQL 15+), in a region close to the Railway
   region of the API.
2. Use a dedicated role for the application. Never point production at a development or
   test database.
3. Copy two connection strings, both with `sslmode=require`:
   - the **pooled** string, for the API's `DATABASE_URL` on Railway;
   - the **direct (non-pooled)** string, for running migrations. Neon recommends direct
     connections for schema migrations.

## Step 2: Apply migrations (before each release that changes the schema)

> **Check before every release.** Run `migrate:status` against Neon: it lists what is pending.
> At the Phase 1B audit (2026-12-05) all 7 migrations then committed were applied. Apply pending
> migrations with this step before the API version that needs them starts.

**Before migrating, take a backup:**

- [ ] In the Neon console, create a branch from the production branch at the current point in
      time, named e.g. `backup-pre-<commit>-<date>`. Don't attach it to any app.
- [ ] Note its name and creation time: that's your restore point.
- [ ] Delete it only once the release has been stable for a while.

**Migration safety reminders:**

- Use the **direct** (non-pooled) connection string, and check the host that `migrate:status`
  prints before running `db:deploy`.
- Proceed only if the pending list is exactly what you expect. Stop on any failed migration,
  drift, or error.
- Never edit a migration that has been applied anywhere; fix forward with a new one.
- If a migration's pre-check stops it (it names the conflicting rows), fix the data, run
  `prisma migrate resolve --rolled-back <name>`, then `db:deploy` again, or restore the backup
  branch.

> **SLA pause gate (M9).** The M8 migration `20261110000000_sla_pause_while_pending` is kept
> exactly as written, and `20261130000000_sla_pause_gate` follows it. On a database that still
> has pre-M8 data, the M8 migration stamps `PENDING` tickets with the **database** clock and adds
> `Ticket_sla_pause_check`: while the previous API is still serving, its attempts to move such a
> ticket out of `PENDING` fail (500, nothing corrupted). **Apply these two migrations with the
> API stopped** (or accept those failures until the new API is up). The gate migration changes
> no ticket: it infers `ACTIVE` if any ticket already has a pause start, otherwise `DORMANT`.
> Turning pausing on is then a **second step**, once only gate-aware API instances run: set
> `SLA_PAUSE_GATE_ACTION=activate` and restart. Activation briefly locks the Ticket table
> (ticket writes wait; reads continue), stamps `PENDING` tickets with the API's own clock, and
> completes before the API listens. Its outcome is logged; after a failure the API reads the gate
> back and logs whether the change committed (`committed`, `not_committed`, `not_attempted`, or
> `unknown` if the database is unreachable: then run it again). Each API instance uses its own clock,
> so pause credit across overlapping instances is exact only to within their clock offset
> (docs/architecture/data-model.md, "SLA pause gate"). **Before rolling back to an API older
> than M8**, deactivate the gate and confirm it: see "Rollback" below.

From a trusted machine with this repository checked out at the commit being released:

```sh
# bash
export DATABASE_URL='<Neon direct connection string>'
pnpm --filter @pulsedesk/db run migrate:status   # confirm it names the Neon host and lists pending migrations
pnpm db:deploy                                    # prisma migrate deploy: applies pending migrations only
unset DATABASE_URL
```

```powershell
# PowerShell
$env:DATABASE_URL = '<Neon direct connection string>'
pnpm --filter @pulsedesk/db run migrate:status
pnpm db:deploy
Remove-Item Env:DATABASE_URL
```

A `DATABASE_URL` set in the shell wins over the one in your local `.env`. Check the host
that `migrate:status` prints before running `db:deploy`. Apply migrations **before** the new
API version starts, and keep migrations backwards-compatible with the running version
(add first, remove later).

> **Invitations and member management** add migration `20261031000000_invitation_lifecycle` (additive: two
> nullable `Invitation` columns, CHECKs and a partial unique index). Apply it **before** the new
> API starts (step 2): the API writes the new columns. It refuses to run if existing invitation
> rows break the new rules (none are expected: no code wrote invitations before), naming them.
> No new environment variables; invitation tokens are hashed with `SESSION_SECRET`, so rotating
> that secret also invalidates open invitation links. There is no email delivery: inviters copy
> the link shown once, and the link is a bearer credential until email delivery exists
> (docs/architecture/auth-and-sessions.md §11).
>
> **Rolling this migration back** (by hand, if ever needed): before dropping anything, delete
> the invitations that have ended — `DELETE FROM "Invitation" WHERE "revokedAt" IS NOT NULL OR
"acceptedAt" IS NOT NULL` (their history stays in `AuditLog`). Dropping `revokedAt` otherwise
> makes every revoked invitation open again, its link valid for any later API version, and
> re-applying the migration would stop on the duplicate open invitations. Then follow the
> comment at the top of the migration.

> **Audit integrity** adds migration `20261205000000_audit_integrity` (additive): the
> append-only `OrganizationDeletion` table, triggers that make `AuditLog` append-only (UPDATE,
> DELETE and TRUNCATE refused, except the actor foreign key's `SET NULL` and the cascade from
> deleting an organization), and the index `Ticket(organizationId, updatedAt, number)`.
> Apply it **before** the API that writes `OrganizationDeletion` starts: that API's organization
> deletion fails (and rolls back) on a database without the table. The previous API runs fine on
> the migrated schema. The index is built without `CONCURRENTLY`, so ticket writes wait while it
> builds (well under a second at portfolio scale). Its header comment gives the manual rollback.
> **Not applied to Neon** as of 2026-12-05: applying it needs the operator's approval.

> **SLA policy management** adds no migration: it uses the existing `SlaPolicy` and
> `SlaTarget` tables. It adds `GET`/`PUT /api/v1/sla-policy`, which the new `/sla` page calls,
> so deploy the API before the web app (the order below). A web app deployed first shows
> “Couldn’t load SLA targets” on `/sla` until the API catches up; nothing else is affected.
> Nothing is backfilled: organizations without a default policy get one when an admin first
> saves targets, and existing tickets keep their due dates.

**Release order** when a release changes the schema or the API's responses:

1. Apply the migrations (this step).
2. Deploy the API on Railway (Step 3) and wait until `curl -i "$API/health"` returns `200`
   (with the new `APP_VERSION`, if you set one). `/health` is liveness only and doesn't touch
   the database. `$API/health/ready` always answers `403`: only Vercel's proxy adds the secret.
   - **Later releases:** the Vercel deployment that is already live proxies to the new API, so
     check `curl -i "$WEB/health/ready"` now. It must return `200 {"status":"ready",…}` before
     you deploy the web app; a `503` means the API can't reach the database, so stop and fix it.
   - **First release:** there is no Vercel deployment yet, so the database can't be checked
     through the proxy before the web app exists. Go on to step 3, then check
     `$WEB/health/ready` straight away, and treat a `503` as a failed release.

   Don't call `$API/health/ready` with the secret yourself: it would put the secret in your
   shell history.

3. Deploy the web app on Vercel. It validates API responses strictly, so a web build that
   expects new fields (e.g. the SLA breach markers and event `actorType`) can't load ticket
   pages from an older API. Its deployment also carries the proxy (`apps/web/vercel.json`), so
   on a first release this is the first point where `$WEB/health/ready` can be checked.

If Railway deploys every push to `main`, or Vercel builds every push, one push starts both at once:
deploy such releases by hand, in this order.

> **Never run any of these against production:** `pnpm db:seed`, `pnpm db:migrate` /
> `prisma migrate dev`, `prisma migrate reset`, `prisma db push`, `pnpm test:integration`,
> `pnpm test:e2e`. The integration suite **wipes** whatever `TEST_DATABASE_URL` points at,
> and E2E signs up throwaway users, so never set `TEST_DATABASE_URL` to a production
> string. The seed refuses `NODE_ENV=production`, but don't rely on that guard.

## Step 3: Railway service (the API)

The API is one Railway service built from this repository, with **one replica**. Its build and
start settings live in Railway's dashboard (there is no `railway.json` in the repository) and
have **not been verified** against this guide. Whatever they are, they must be equivalent to the
following:

| Requirement    | Value                                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Root           | The repository root (the workspace and lockfile are needed)                                                                     |
| Build          | `NODE_ENV=development npx --yes pnpm@11.21.0 install --frozen-lockfile && npx --yes pnpm@11.21.0 --filter @pulsedesk/api build` |
| Start          | `node apps/api/dist/server.js`                                                                                                  |
| Health check   | `/health` (never `/health/ready`)                                                                                               |
| Replicas       | 1                                                                                                                               |
| Deploy trigger | Your choice. If it deploys every push, migrations (Step 2) must already be applied when the push lands.                         |

- `NODE_ENV=development` applies to the install step only, so pnpm installs the
  devDependencies the build needs (`tsx`, `esbuild`) even though the service's `NODE_ENV` is
  `production`.
- The install runs `prisma generate` (the `packages/db` postinstall). The build bundles the API
  and workspace packages into `apps/api/dist/server.js`; third-party packages resolve from the
  installed `node_modules`.
- `/health` is liveness only and doesn't touch the database, so a Neon hiccup doesn't make
  Railway restart a healthy process. `/health/ready` requires the proxy secret anyway.
- **Port:** Railway injects `PORT`, but the API reads only `API_PORT`. Set `API_PORT` to the port
  Railway routes the service's public domain to, and `API_HOST=0.0.0.0`.

### Railway environment variables

| Variable                              | Value                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                            | `production`                                                                                                                                                                                                                                                                                                                          |
| `DATABASE_URL`                        | Neon **pooled** connection string (secret)                                                                                                                                                                                                                                                                                            |
| `SESSION_SECRET`                      | Generated value (secret). Rotating it signs everyone out and invalidates open invitation links.                                                                                                                                                                                                                                       |
| `SESSION_COOKIE_NAME`                 | `__Host-pd_sid` (required in production)                                                                                                                                                                                                                                                                                              |
| `SESSION_COOKIE_SECURE`               | `true` (required in production)                                                                                                                                                                                                                                                                                                       |
| `WEB_ORIGIN`                          | The exact public origin of the Vercel site, with no path or trailing slash. Comma-separate several.                                                                                                                                                                                                                                   |
| `TRUST_PROXY_HOPS`                    | Currently `1`. **Unverified**: see "Client IPs and `TRUST_PROXY_HOPS`" before relying on per-client rate limits or logged IPs.                                                                                                                                                                                                        |
| `PROXY_SHARED_SECRET`                 | Generated value (secret). Identical to the Vercel value.                                                                                                                                                                                                                                                                              |
| `PROXY_DIAGNOSTIC_USER_IDS`           | **Leave unset.** Set only during a hop-count measurement (see "Client IPs and `TRUST_PROXY_HOPS`"), then unset again.                                                                                                                                                                                                                 |
| `API_HOST`                            | `0.0.0.0`                                                                                                                                                                                                                                                                                                                             |
| `API_PORT`                            | The port Railway routes to (see above).                                                                                                                                                                                                                                                                                               |
| `LOG_LEVEL`                           | `info`                                                                                                                                                                                                                                                                                                                                |
| `APP_VERSION`                         | Optional: the release tag or commit SHA (shown by `/health`).                                                                                                                                                                                                                                                                         |
| `RATE_LIMIT_GLOBAL_PER_MINUTE`        | Optional. Default **`300`** requests per minute per client IP (`GET /health` is exempt). Per-client only if `TRUST_PROXY_HOPS` is right.                                                                                                                                                                                              |
| `SHUTDOWN_TIMEOUT_MS`                 | Optional. Default **`10000`**: how long in-flight requests get on `SIGTERM`; background jobs get this minus 2 s, and the process exits by this plus 5 s. Railway's documented default grace period is **0 s**, so this is best effort unless `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` is at least this plus 6 s (see "Background jobs"). |
| `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | Railway's own setting: seconds between `SIGTERM` and `SIGKILL` (documented default **`0`**). Currently **`16`**, saved 2026-12-09; it applies from the next deployment.                                                                                                                                                               |
| `JOB_SCHEDULER`                       | Optional. Default **`timer`**. `durable` runs the jobs under PostgreSQL leases once the `20261209000000_durable_jobs` migration is applied; see "Background jobs: durable scheduler".                                                                                                                                                 |
| `JOB_LEASE_SECONDS`                   | Optional. Default **`120`** (90–600). Durable mode only: heartbeat every lease/8, a run stops itself 75 s after its last confirmed heartbeat.                                                                                                                                                                                         |
| `JOB_RUN_RETENTION_DAYS`              | Optional. Default **`14`** (1–365). Durable mode only: finished `JobRun` rows older than this are pruned daily; running ones never.                                                                                                                                                                                                   |
| `OPS_USER_IDS`                        | Optional, **leave unset** unless an operator needs `GET /api/v1/ops/jobs` (comma-separated user UUIDs, at most 5). Independent of `PROXY_DIAGNOSTIC_USER_IDS`.                                                                                                                                                                        |
| `SLA_SWEEP_INTERVAL_SECONDS`          | Optional. Default **`60`** (0–3600; `0` = off). Never runs with `NODE_ENV=test`.                                                                                                                                                                                                                                                      |
| `SLA_SWEEP_BATCH_SIZE`                | Optional. Default **`100`** (1–1000); at most 10 batches per SLA target per run.                                                                                                                                                                                                                                                      |
| `AUTO_CLOSE_SWEEP_INTERVAL_SECONDS`   | Optional. Default **`300`** (0–3600; `0` = off).                                                                                                                                                                                                                                                                                      |
| `AUTO_CLOSE_BATCH_SIZE`               | Optional. Default **`100`** (1–1000); at most 10 batches per run.                                                                                                                                                                                                                                                                     |
| `SESSION_CLEANUP_INTERVAL_SECONDS`    | Optional. Default **`3600`** (0–86400; `0` = off). Deletes sessions ended over `SESSION_RETENTION_DAYS` ago; never an active one.                                                                                                                                                                                                     |
| `SESSION_CLEANUP_BATCH_SIZE`          | Optional. Default **`500`** (1–5000); at most 10 batches per run.                                                                                                                                                                                                                                                                     |
| `SESSION_RETENTION_DAYS`              | Optional. Default **`30`** (1–365): how long ended sessions are kept before deletion.                                                                                                                                                                                                                                                 |
| `SLA_PAUSE_GATE_ACTION`               | Currently `none`. `activate` or `deactivate` runs once at startup, before the server listens (see "SLA pause gate" above). Idempotent.                                                                                                                                                                                                |
| `DB_TENANT_CONTEXT`                   | Leave **unset** in production during Phase 3 M2 (`off` is accepted; `on` is refused at startup). See "Database context" in docs/architecture/data-model.md.                                                                                                                                                                           |
| `DB_CONTEXT_VIOLATIONS`               | Leave **unset** (the client stays inert). `log` reports context violations by name only; `enforce` is refused in production during M2.                                                                                                                                                                                                |
| `DB_TENANT_GUARD`                     | Optional. Unset keeps the default (`off` in production). `log` reports unscoped tenant queries by name only, without changing them.                                                                                                                                                                                                   |

`SESSION_IDLE_TIMEOUT_MINUTES`, `SESSION_ABSOLUTE_TIMEOUT_DAYS`,
`RATE_LIMIT_AUTH_PER_15_MINUTES` and `RATE_LIMIT_ACCOUNT_PER_15_MINUTES` are also optional; their
defaults are in `.env.example`. The API validates every variable at startup and exits with a list
of problems if any rule fails. It never prints the values.

### Client IPs and `TRUST_PROXY_HOPS`

> **Open operational item (not resolved in code).** `TRUST_PROXY_HOPS=1` is set on Railway, but
> it has not been shown to match the real chain Vercel → Railway's edge → the API. Read-only
> production checks in the Phase 1A audit saw the API resolve the client IP to an address that
> changed between requests from one client, consistent with the count being **too low** (a
> proxy's address, not the visitor's). A forged `X-Forwarded-For` was **not** adopted, so the
> setting is not exploitable; it is inaccurate. Until it is measured:
>
> - per-client-IP rate limits may in effect be shared by visitors behind the same proxy IP;
> - IP addresses in audit entries and session lists may be proxy addresses.
>
> Nothing in the code guesses the number. A **temporary** diagnostic endpoint exists only to
> measure it (below); remove it once the value is set.

`TRUST_PROXY_HOPS` is Express's `trust proxy` hop count: it decides which `X-Forwarded-For` entry,
counted **from the right**, becomes the client IP. Each proxy appends the address it received the
request from, so whatever a client writes into the header itself sits to the left. With `n`
entries numbered 1 to `n` from the left and `N` hops, `req.ip` is the direct connection when
`N = 0`, entry `n - N + 1` when `1 <= N <= n`, and the leftmost (client-writable) entry when
`N > n`.

- **Too low:** the client IP is a proxy's address, and visitors share one rate-limit budget.
- **Too high:** a client-supplied `X-Forwarded-For` entry can choose its own IP.

Requests that skip Vercel never reach the rate limiter (they get the 403 first).
`apps/api/test/integration/auth.int.test.ts` pins the semantics for 0, 1 and 2 hops.

**Logs never hold client IPs.** Request log lines keep only an allowlist of headers (`host`,
`user-agent`, `content-type`, `content-length`, `origin`, `accept`, `x-request-id`), so
`X-Forwarded-For`, `X-Real-IP`, `X-Vercel-Forwarded-For`, `Forwarded`, location headers such as
`X-Vercel-IP-City` and anything else a proxy adds never reach them; the forwarding headers are
also redacted as a second layer. Security log lines carry no `ipAddress`, and the rate limiter's
invalid-IP console warning is turned off. So the hop count can't be read from logs. Sessions and
audit entries still store the resolved address in the database.

**The diagnostic: `GET /api/v1/account/proxy-chain` (TEMPORARY).** Operators only: a signed-in
user whose ID is listed in `PROXY_DIAGNOSTIC_USER_IDS` (comma-separated UUIDs, at most 5; unset
by default, which disables it). Everyone else, signed in or not, gets the standard 404 for an
unknown route. Through Vercel only (proxy secret), under the global rate limit,
`Cache-Control: no-store`, logged only as the usual request line. It answers integers, booleans
and nulls only, never an address or header value (`apps/api/src/modules/account/proxy-chain.ts`):

| Field                       | Meaning                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------ |
| `forwardedEntries`          | `n`, the `X-Forwarded-For` entries the API received, counted as Express counts them        |
| `trustedHops`               | the running `TRUST_PROXY_HOPS`                                                             |
| `selectedPosition`          | the entry Express chose as `req.ip` (read back from Express); `0` is the direct connection |
| `markerPosition`            | the position of the forged documentation address `203.0.113.9`, or `null`                  |
| `vercelClientPosition`      | the rightmost entry equal to `X-Vercel-Forwarded-For` (else `X-Real-IP`), or `null`        |
| `vercelForwardedForPresent` | whether `X-Vercel-Forwarded-For` reached the API                                           |
| `realIpPresent`             | whether `X-Real-IP` reached the API                                                        |

**To measure it (an operator task, after the release that contains the endpoint):**

1. With approval, set `PROXY_DIAGNOSTIC_USER_IDS` on Railway to your own user ID (it restarts
   the service). Your ID is `user.id` in the response to `GET /api/v1/auth/session`, visible in
   the browser's network panel while signed in. Don't paste it into tickets, chat or docs.
2. Sign in on the production site, open the browser's developer console on that page (same
   origin: the session cookie never leaves the browser) and run, three times about 20 seconds
   apart:
   `await (await fetch('/api/v1/account/proxy-chain')).json()`
3. Run it three times with a forged entry:
   `await (await fetch('/api/v1/account/proxy-chain', { headers: { 'X-Forwarded-For': '203.0.113.9' } })).json()`
4. Let `p` be `vercelClientPosition` from step 2. The value is `forwardedEntries - p + 1`, valid
   only if all of these hold; otherwise **stop** (no hop count is correct, and the code would
   have to read a Vercel-provided header instead):
   - `forwardedEntries` and `vercelClientPosition` are the same in all three ordinary calls, and
     `vercelClientPosition` is not `null`;
   - in the forged calls, `forwardedEntries - vercelClientPosition` is the same as in step 2
     (the marker is either `null`, or at a position left of `vercelClientPosition`);
   - the computed value would never select `markerPosition`.
5. Change `TRUST_PROXY_HOPS` on Railway only with approval (it restarts the service), repeat steps
   2-3 and check that `selectedPosition` now equals `vercelClientPosition` and never
   `markerPosition`. Then run check 6 in "Verify after deploying".
6. Unset `PROXY_DIAGNOSTIC_USER_IDS` on Railway (with approval) as soon as the measurement is
   done; the endpoint then answers 404 to everyone. Remove the endpoint in the next release
   (`proxy-chain.ts`, its route in `account.routes.ts`, the variable in `env.ts` and their tests).
   Keep the header allowlist and redaction.

## Step 4: Vercel project (the frontend and proxy)

Import `faiza-ijaz0/pulse-desk` (**Add New → Project**):

| Setting                                                    | Value                                                                         |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Framework Preset                                           | Vite                                                                          |
| Root Directory                                             | `apps/web`                                                                    |
| Include files outside the root directory in the Build Step | **Enabled** (the default). `@pulsedesk/shared` and the root lockfile need it. |
| Build / Output / Install Command                           | Leave **un-overridden**; `vercel.json` sets them                              |
| Node.js Version                                            | 24.x                                                                          |
| Production Branch                                          | `main`                                                                        |

Environment variables (**Settings → Environment Variables**), both server-side:

| Variable               | Value                                                                           | Environments |
| ---------------------- | ------------------------------------------------------------------------------- | ------------ |
| `PULSEDESK_API_ORIGIN` | The Railway service's public origin: `https://`, no path, **no trailing slash** | Production   |
| `PROXY_SHARED_SECRET`  | The same generated value as on Railway. Mark it **Sensitive**.                  | Production   |

- **Set both before the first production deployment, and redeploy after changing either
  one.**
  - If `PULSEDESK_API_ORIGIN` is missing, the proxy destination stays a literal
    `${PULSEDESK_API_ORIGIN}/…` and API calls fail.
  - If `PROXY_SHARED_SECRET` is missing, the header is the literal text
    `${PROXY_SHARED_SECRET}`, which the API rejects with 403.
  - Either way, the result fails closed.
- Neither variable starts with `VITE_`, so Vite never inlines them. The web build reads no
  environment variables into the bundle.
- **Preview deployments:** leave both variables unset for Preview unless previews should
  use the production API. If they do, also add each preview origin to `WEB_ORIGIN`, or
  every sign-in from a preview fails the CSRF check (`CSRF_ORIGIN_MISMATCH`).

The cookie is set by the API's response but stored for the Vercel domain, because that's
the origin the browser requested. `__Host-` requires exactly that: HTTPS, no `Domain`,
`Path=/`.

## Rotating `PROXY_SHARED_SECRET`

The API accepts one value at a time, so a rotation has a short window of `403`s. Do it at a
quiet time:

1. Generate the new value.
2. Update it on Vercel. That takes effect on the next deployment, so don't redeploy yet.
3. Update it on Railway. The service restarts, and requests from the current Vercel
   deployment are rejected from that moment.
4. Immediately redeploy Vercel (**Deployments → Redeploy** the current production
   deployment).
5. Run the `/api/v1/auth/session` checks from "Verify" below.

## Background jobs: limits and costs

Three jobs run **inside the API process**: on timers by default (`JOB_SCHEDULER=timer`,
`apps/api/src/lib/periodic-job.ts`), or under PostgreSQL leases (`JOB_SCHEDULER=durable`,
`apps/api/src/lib/jobs/`; design in
[docs/architecture/background-jobs.md](architecture/background-jobs.md)). Either way: no overlap
between runs, bounded batches per run, and a stop on shutdown that finishes the current ticket.
The SLA and auto-close sweeps judge deadlines against PostgreSQL's time, in both modes.

| Job              | Default interval | Bound per run                       | What it does                                                  |
| ---------------- | ---------------- | ----------------------------------- | ------------------------------------------------------------- |
| SLA breach sweep | 60 s             | 10 batches × 100 tickets per target | Records first-response and resolution breaches                |
| Auto-close sweep | 300 s            | 10 batches × 100 tickets            | Closes quiet solved tickets for organizations that enabled it |
| Session cleanup  | 3600 s           | 10 batches × 500 sessions           | Deletes sessions ended more than `SESSION_RETENTION_DAYS` ago |

Limitations:

- **No scheduler outside the process.** If the API is down, nothing runs; each job catches up on
  its next run (a breach is recorded late, not lost). In durable mode the schedule survives
  restarts: an overdue job runs on the first tick after startup instead of one interval later.
- **Single instance assumed.** More replicas stay correct (row locks, `SKIP LOCKED`) but repeat
  the scanning, and the in-memory rate limits split per instance.
- **A run can be truncated** by its batch bound; the rest waits for the next run (logged as
  `truncated`).
- **Costs: the jobs keep the stack awake.** The SLA sweep queries the database every minute, so
  Neon's compute never reaches its idle auto-suspend while the API runs, and the API process is
  never idle. On usage-billed or compute-hour-capped plans that is continuous compute usage.
  To trade timeliness for cost, raise `SLA_SWEEP_INTERVAL_SECONDS` (breaches are then recorded up
  to that much later; the SLA state shown on tickets is computed live and is unaffected) or set
  it to `0`. Check both providers' current pricing pages rather than figures here.
- If Railway's app sleeping were enabled, the timers would stop while the service sleeps, and
  their database traffic would likely keep it from sleeping at all.

**Hosting notes:**

- **Neon:** idle compute is suspended when nothing queries it, so the first query after a pause
  is slower. Storage and compute are capped on the free plan.
- **Vercel (Hobby plan):** for personal, non-commercial projects. Vercel waits up to 120 seconds
  for an external origin before answering `502`.
- **Slow or restarting API:** the web app retries gateway errors and non-JSON interstitials and
  shows _"Connecting to PulseDesk…"_ meanwhile; after ≈ 45 s of retries it shows _"PulseDesk isn't
  responding"_ with **Try again**. Sign-in forms that fail once with _"starting up or briefly
  unavailable"_ are not resubmitted automatically.

## Background jobs: durable scheduler

Timer mode stays the default; durable mode is opt-in, per environment, and reversible with one
variable. Every step below that touches production needs its own approval.

### Rollout

1. **Apply the migration** `20261209000000_durable_jobs` (Step 2, `pnpm db:deploy` with the Neon
   **direct** connection). It only adds `JobSchedule` and `JobRun`; the running API (any mode)
   ignores them. Verify read-only: `pnpm --filter @pulsedesk/db exec prisma migrate status`
   reports no pending migration.
2. **Deploy** the release with `JOB_SCHEDULER` unset (timer mode). Database time for the sweeps is
   live from here. Check `/health`, `/health/ready` and the startup logs: `job.scheduler_started`
   with `activeMode: "timer"`.
3. **Optional:** set `OPS_USER_IDS` to an operator's own user ID, to read
   `GET /api/v1/ops/jobs` (signed in, through the Vercel site). Anyone else gets a 404.
4. **Switch:** set `JOB_SCHEDULER=durable` (Railway redeploys). Expect, in the logs:
   `job.scheduler_started` with `activeMode: "durable"`, then `job.finished` lines (info when a
   run did something; quiet runs are debug). In the status report: `activeMode: "durable"`,
   `sla-sweep` with a `lastSucceededAt` that moves every minute, `session-cleanup` with
   `enabled: false` (its interval is 0 in production), nothing `overdue` or `stuck`.
5. **Watch for a day.** `runsLast24h` should show about 1440 `succeeded` SLA runs and few or no
   `failed` / `abandoned` ones.

During a deploy's overlap the old instance (timers or leases) and the new one may both sweep:
that is safe (per-ticket idempotency), as it always was.

### Troubleshooting

| Symptom (logs or status)                                           | Meaning and action                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `job.scheduler_fallback`, `activeMode: "durable-fallback"`         | Durable was requested but can't run; the timers run instead. `reason`: `TABLES_MISSING` (apply the migration), `SCHEMA_MISMATCH` (migration incomplete or edited), `PERMISSION_DENIED` (database role), `INIT_FAILED` (see `errorCode`). Fix, then restart. |
| `job.scheduler_initializing`, `activeMode: "durable-initializing"` | The database was unreachable at startup; it retries (up to every 60 s) and starts durable mode by itself once it answers. No job runs meanwhile.                                                                                                            |
| `job.lease_lost` / `job.abandoned_recovered`                       | A run lost its lease (stall, kill, slow heartbeat); another claim took over. Occasional ones after deploys are expected.                                                                                                                                    |
| `job.failed`, rising `consecutiveFailures`                         | The job body failed; retried after 30 s, 60 s, … up to its interval. `lastErrorCode` says why (a SQLSTATE or Prisma code).                                                                                                                                  |
| `job.handler_stuck`, `stuck: true`                                 | A handler hasn't returned long after its deadline (likely a hung connection). Alert only: restart the API to clear it.                                                                                                                                      |
| `overdue: true`                                                    | The job hasn't run for over max(2 × interval, lease). Check for any of the above.                                                                                                                                                                           |
| `stateAvailable: false`                                            | The status couldn't read the tables just now (`stateErrorCode`); the jobs themselves may still be fine.                                                                                                                                                     |

### Rollback to timer mode

- **Unset `JOB_SCHEDULER`** (or set `timer`): Railway redeploys and the timers run. The tables
  stay; a lease left behind just expires. Switching back to durable later resumes from the stored
  schedule.
- Rolling back the **API release** (to `3f900a2` or earlier) also reverts the sweeps to the
  application clock; the new tables are ignored.
- Dropping the tables needs a new, reviewed migration (steps in the migration's header comment),
  only once no instance runs durable mode. Never `prisma migrate reset`.

### Shutdown and Railway's grace period

Railway's documented default between `SIGTERM` and `SIGKILL` is **0 seconds**
(`RAILWAY_DEPLOYMENT_DRAINING_SECONDS`). PulseDesk has **16 s** saved (2026-12-09), which applies
from the deployment after it was saved; it covers `SHUTDOWN_TIMEOUT_MS` (10 s) plus the 5 s
hard-exit backstop. Even so, **graceful shutdown is best effort**: a run killed mid-way is
recovered when its lease expires (≤ 120 s), marked `abandoned`, and run again. That lease-expiry
recovery, not the grace period, is the correctness guarantee.

## Verify after deploying

Replace `$WEB` with the Vercel origin and `$API` with the Railway origin. Run the commands in
a shell where neither secret is set. None of these steps needs the secret.

**1. Direct access to Railway is refused (except liveness):**

```sh
curl -i "$API/health"                       # 200, JSON {"status":"ok",...}, Cache-Control: no-store
curl -i "$API/health/ready"                 # 403 {"code":"FORBIDDEN",...}
curl -i "$API/api/v1/auth/session"          # 403 FORBIDDEN (not 401: it never reached the API routes)
curl -i -X POST "$API/api/v1/auth/login" -H 'Origin: '"$WEB" -H 'Content-Type: application/json' -d '{}'   # 403
curl -i "$API/api/v1/auth/session" -H 'x-pulsedesk-proxy-secret: guessed-value'                             # 403
```

**2. Through Vercel, the secret is injected and client copies are overwritten:**

```sh
curl -i "$WEB/health"                       # 200 JSON from the API (not Vercel's 404 or the SPA HTML)
curl -i "$WEB/health/ready"                 # 200 {"status":"ready","checks":{"database":"ok"}}; 503 = database unreachable
curl -i "$WEB/api/v1/auth/session"          # 401 UNAUTHENTICATED, proving the proxy secret was accepted
curl -i "$WEB/api/v1/auth/session" -H 'x-pulsedesk-proxy-secret: wrong'   # still 401: Vercel replaced the client's header
```

> **The decisive check: `GET $WEB/api/v1/auth/session` with no cookie must return `401`,
> not `403`.**
>
> - **`401 UNAUTHENTICATED`:** the request got past the proxy-secret check and reached the
>   API's routes. Vercel is forwarding the correct `PROXY_SHARED_SECRET`.
> - **`403 FORBIDDEN`:** the API rejected the proxy secret. The Vercel value is missing,
>   wasn't expanded (it then arrives as the literal text `${PROXY_SHARED_SECRET}`), or
>   differs from Railway's. Fix the variable on Vercel and redeploy.
>   - If the value is identical on both sides and you still get `403`, re-add the Vercel
>     variable without the **Sensitive** flag and redeploy. Vercel doesn't document whether
>     request-time route expansion can read Sensitive variables.
> - `GET $WEB/health` returning `200` proves **nothing** about the secret: `/health` is
>   public and never checks it.

Check that these responses have `cache-control: no-store` and that `x-vercel-cache` is never
`HIT`. Check that none of them contains `x-pulsedesk-proxy-secret` or the secret's value.

**3. The secret isn't in the frontend.** Open the site, view the page source and the
loaded JavaScript (**DevTools → Sources**), and search for `proxy-secret` and for the first
few characters of the secret: no matches. In **Network**, the browser's own requests
carry no such header. Vercel adds it after the request leaves the browser.

**4. Sign-up, sign-in, session restore, sign-out:**

1. Sign up at `$WEB/signup`. You land on the dashboard.
2. In **DevTools → Application → Cookies**, `__Host-pd_sid` is `HttpOnly`, `Secure`,
   `SameSite=Lax`, `Path=/`, with no `Domain`.
3. Reload. The session is restored without signing in again.
4. Sign out. You return to `/login`, the cookie is gone, and
   `fetch('/api/v1/auth/session').then(r => r.status)` in the console returns `401`.
5. Sign in again with the same account.

**5. Tenant isolation.** Sign up two accounts with two organizations, A and B, in two
browser profiles. Signed in as B, run in the console:

```js
await fetch('/api/v1/auth/active-organization', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ organizationId: '<organization A id>' }),
}).then((r) => r.status); // 404 NOT_FOUND, exactly like an organization that doesn't exist
```

Then check that `GET /api/v1/members` for B lists only B's members. Get organization A's id
from A's `GET /api/v1/auth/session` response.

**6. Rate limiting is per visitor.**

1. Sign in with a wrong password repeatedly. After `RATE_LIMIT_AUTH_PER_15_MINUTES`
   failures (default 10) you get _"Too many attempts"_ (`429`).
2. From a different network (e.g. a phone off Wi-Fi), signing in still works.
   - If the other network is limited too, `TRUST_PROXY_HOPS` is too low: everyone shares
     Vercel's IP.
   - If adding `-H 'X-Forwarded-For: 203.0.113.9'` to a curl through `$WEB` resets your
     budget, it is too high.

**7. CSRF:**

```sh
curl -i -X POST "$WEB/api/v1/auth/login" -H 'Origin: https://evil.example' -H 'Content-Type: application/json' -d '{"email":"a@b.c","password":"x"}'   # 403 CSRF_ORIGIN_MISMATCH
curl -i -X POST "$WEB/api/v1/auth/login" -H 'Content-Type: application/json' -d '{"email":"a@b.c","password":"x"}'                                  # 403 CSRF_ORIGIN_MISMATCH (no Origin)
```

**8. Restart.** Right after a redeploy, open `$WEB/dashboard` while signed in.

- Expected: _"Connecting to PulseDesk…"_, then the dashboard, without a sign-in prompt.
- In **Network**, note what `/api/v1/auth/session` returned while the service was
  starting: a slow `200`, `502`/`503`/`504`, or an HTML page. A slow `200` (the request was
  held) is the best case.
- If the API answered with something else that isn't retried, record it and adjust
  `isTransientApiError` in `apps/web/src/lib/retry.ts`.

**9. Logs.** In Railway's logs, request lines show `"x-pulsedesk-proxy-secret":"[REDACTED]"`
and `"cookie":"[REDACTED]"`, never the values.

**10. Feature smoke checks.** In a throwaway organization created for the check:

- [ ] Create a ticket, reply, add an internal note, change status and priority; the timeline
      shows each change, and the inbox shows an SLA badge.
- [ ] **Dashboard** (`/dashboard`): shows the **Live** badge and counts that ticket (active,
      by status, workload); an agent's dashboard shows only their own tickets.
- [ ] **Analytics** (`/analytics`): the last 30 days count that ticket as created (and the
      reply and solve, if you made them); switching to 7 days changes the URL and the figures.
- [ ] **SLA policies** (`/sla`): targets load, and an owner can save them; an agent sees them
      read-only.
- [ ] **Settings:** rename the organization and change the auto-close delay; both persist after
      a reload.
- [ ] **Team:** invite an email as Agent, open the link in a private window, sign up from it,
      and land in the organization as an agent; revoke a second invitation and check its link
      is refused.
- [ ] Railway's logs show "SLA breach sweep scheduled", "Auto-close sweep scheduled" and
      "Session cleanup scheduled" at startup, and no job errors afterwards.

**11. Security headers.**

```sh
curl -sI "$WEB/login"         # SPA: the CSP, HSTS, COOP and CORP from "SPA security headers"
curl -sI "$WEB/api/v1/auth/session"   # API: default-src 'none' from helmet, not the SPA's CSP
```

- [ ] The SPA response has each header from the table once, including exactly one
      `Strict-Transport-Security`.
- [ ] In the browser's developer tools, the console shows no "Content Security Policy" errors
      while you sign in, open a ticket, open the command menu (`Ctrl/⌘ K`) and a dialog.

## Rollback

- **Prefer rolling the applications back and leaving the database as it is.** Migrations are
  additive, so the previous API version keeps working on the newer schema, with one exception:
  the SLA pause data from M8. A pre-M8 API can't work with tickets that carry a pause start, so
  **an SLA pause gate that is `ACTIVE` must be deactivated, and that confirmed, before rolling
  back to an API older than M8** (below). Rolling back between gate-aware versions (M9 or
  later) needs no such step.
- **Background jobs:** to leave durable mode, unset `JOB_SCHEDULER` (see "Background jobs:
  durable scheduler"); no database step is needed.
- **Order:** roll back the web app first (Vercel: promote the previous deployment), then the
  API (Railway: redeploy the previous deployment). The new web app validates the new API's
  responses strictly, so it can't run against an older API. Then repeat checks 2 and 4.
- **Database:** Prisma has no down-migrations. Fix forward where possible. As a last resort,
  restore from the backup branch made before migrating (writes made since are lost), or undo
  a migration by hand following its steps (in its header comment, or below for M8 and M9), in
  reverse order, which also means removing its row from `_prisma_migrations`.

### Rolling back past the SLA pause (M8 and M9)

**Why.** While the gate is `ACTIVE`, every `PENDING` ticket carries a pause start
(`"slaPausedAt"`), and `Ticket_sla_pause_check` only allows one on a `PENDING` ticket. A pre-M8
API doesn't know the column: when it moves such a ticket out of `PENDING` (to Open, On hold or
Solved), the CHECK rejects the update and the request fails with a 500. A pre-M8 web app also
doesn't know the `paused` SLA state, which the API reports for those tickets. The gate can be
`ACTIVE` even if nobody activated it: the gate migration infers `ACTIVE` when the M8 migration's
backfill stamped tickets that were already `PENDING`. **Check the gate's state; don't assume it.**

Deactivation ends every running pause at one instant (banked into `"slaPausedMs"`, due dates moved
out as when a ticket leaves `PENDING`) and leaves no pause start anywhere (invariant I2, re-checked
before it commits). After that, a pre-M8 API works normally on the M8/M9 schema: it never sees a
pause start, the extra columns have defaults, and the CHECK always holds.

**Steps, in this order:**

1. **Deactivate on the current, gate-aware API.** Set `SLA_PAUSE_GATE_ACTION=deactivate` on
   Railway and restart (or redeploy) the current API, not the old one: only gate-aware code can
   run the action. It runs before the API listens.
2. **Confirm from the API's log** that this start logged `SLA pause gate deactivate: deactivated`
   (pauses ended now) or `SLA pause gate deactivate: noop` with `already_dormant`.
   - `SLA pause gate deactivate: refused` (for example a gate row that is missing or on another
     contract, or pause starts under a `DORMANT` gate; the line lists the `violations`):
     **stop**. Nothing was changed; resolve the named violation first
     (docs/architecture/data-model.md, "SLA pause gate").
   - An error line starting `SLA pause gate deactivate` with `committed: "committed"` ("reported
     an error, but its change is committed"): it did deactivate; continue to step 3. With
     `"not_committed"`, `"not_attempted"` or `"unknown"`: **stop**, fix the cause (often a lock
     timeout behind a long ticket write or seed) and restart again; the action is idempotent.
3. **Confirm in the database**, read-only, on the same database the API uses:

   ```sql
   SELECT "state" FROM "SlaPauseGate" WHERE "id" = 1;                   -- DORMANT
   SELECT count(*) FROM "Ticket" WHERE "slaPausedAt" IS NOT NULL;       -- 0
   ```

   Don't roll back until both hold.

4. **Roll back as usual:** the web app first, then the API (above), then checks 2 and 4. Then set
   `SLA_PAUSE_GATE_ACTION` to `none`: the pre-M8 API ignores it, but a later roll-forward would
   otherwise start with `deactivate` again.
5. **Rolling forward again:** deploy the gate-aware API with `SLA_PAUSE_GATE_ACTION=none` (the gate
   stays `DORMANT`), then turn pausing back on as a second step with `activate` (above).
   Tickets that were `PENDING` meanwhile start pausing at activation, with no credit for the
   time before it.

Only ever roll back to a gate-aware API (M9 or later) or a pre-M8 one. A build with M8's pausing
but without the gate was never released: it would write pause starts while the gate is
`DORMANT`.

**Undoing the migrations by hand** (last resort; normally leave the schema in place, since a
pre-M8 API works on it after the steps above). Only after steps 1–4, with no gate-aware API
running (one would refuse every status change with a 503 once the gate is gone), in this order,
in one transaction:

```sql
-- 20261130000000_sla_pause_gate (M9)
DROP TABLE "SlaPauseGate";
DROP TYPE "SlaPauseGateState";
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261130000000_sla_pause_gate';

-- 20261110000000_sla_pause_while_pending (M8), only after M9 is undone
ALTER TABLE "Ticket" DROP CONSTRAINT "Ticket_sla_pause_check";
ALTER TABLE "Ticket" DROP COLUMN "slaPausedAt", DROP COLUMN "slaPausedMs";
DELETE FROM "_prisma_migrations"
 WHERE "migration_name" = '20261110000000_sla_pause_while_pending';
```

Undoing M8 discards the banked pause totals; due dates already pushed out by finished pauses keep
their values. If M8 is applied again later, its backfill stamps the tickets that are `PENDING`
then with the database clock. The M9 migration's own header comment gives only the `DROP`
statements and says the code then refuses "ticket status changes"; the steps above are the
complete procedure. The applied migration files themselves are never edited.

## What was verified, and how

- **Locally, for every release:** format, lint, typecheck, unit/component tests (including
  proxy-secret enforcement over every registered route), integration tests against a local,
  disposable PostgreSQL, the Playwright E2E suite with the proxy secret enforced, production
  builds (and a check that the secret isn't in `apps/web/dist`), and static validation of
  `vercel.json`.
- **Production, read-only (Phase 1A audit):** the live site and its security headers, the
  proxy-secret behaviour (`/health` public, everything else 403 without the secret, 401 through
  Vercel), and `migrate status` against Neon (7/7 applied, run by the operator).
- **Not verified:** the `TRUST_PROXY_HOPS` value (above).
