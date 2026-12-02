# Deployment

> **These are future deployment instructions.** PulseDesk is not deployed yet, and deployment is
> the last stage of the project. Nothing here has been performed on Render or Vercel; only the
> Neon database steps marked _Done_ below were carried out.

> **Status (2026-10-31):** the repository is prepared for this deployment.
>
> - **Done:** the Neon PostgreSQL production database exists, and its first two migrations
>   (`20261015000000_init`, `20261018000000_defer_message_customer_fk`) have been applied.
> - **Pending (last known status):** three migrations haven't been applied to Neon:
>   `20261026000000_case_insensitive_team_tag_names` and
>   `20261027000000_sla_breach_markers_and_auto_close` (pending at the last check, 2026-10-28),
>   and `20261031000000_invitation_lifecycle` (added since, so not yet on Neon either). Apply
>   them with Step 2 before the API that needs them starts. Check `migrate:status` rather than
>   relying on this note.
> - **Not done:** the Render service and the Vercel project haven't been created, and
>   nothing has been deployed. Steps 3 and 4 and everything under "Verify after deploying"
>   are still for an operator to do.

## Architecture

```
Browser ──HTTPS──▶ Vercel (static SPA + reverse proxy) ──HTTPS + secret header──▶ Render (one Node API instance) ──TLS──▶ Neon PostgreSQL
                    │                                                              │
                    ├─ /assets/*, /index.html … served from apps/web/dist          └─ GET /health public (Render's health check)
                    └─ /api/*, /health, /health/ready proxied to Render                everything else requires the secret header
```

- **One origin for the browser.** The browser only ever talks to the Vercel domain. Vercel
  forwards `/api/*`, `/health` and `/health/ready` to Render. That keeps the `__Host-`
  session cookie first-party, lets `SameSite=Lax` work, and avoids credentialed CORS
  (overview D6).
- **The API only answers the proxy.** Vercel adds `X-PulseDesk-Proxy-Secret` to every
  proxied request. The API rejects any request without the correct value with a generic
  `403`, except `GET /health`. So the public `*.onrender.com` hostname can't be used to
  bypass Vercel.
- **Exactly one API instance.** Rate limits use an in-memory store, so they only hold with a
  single instance until the Redis store lands (overview D12). The SLA breach sweep and the
  auto-close sweep also run inside the API process on timers; with more instances they stay
  correct (row locks), but every instance would repeat the scanning work.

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
so neither the Render hostname nor the secret is in Git.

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
  preview's, as they would come from Render. The **dev server** (`pnpm dev`) doesn't send the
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

| Secret                | Stored in                                                           |
| --------------------- | ------------------------------------------------------------------- |
| `SESSION_SECRET`      | Render only                                                         |
| `PROXY_SHARED_SECRET` | Render **and** Vercel (same value in both, nowhere else)            |
| `DATABASE_URL`        | Render only (plus your shell, temporarily, when you run migrations) |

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

> **Done.** The production database exists. These steps are kept for reference, e.g. if
> the database ever has to be recreated. You still need its **pooled** string for Render's
> `DATABASE_URL` (Step 3).

1. Create a Neon project and database (PostgreSQL 15+), in a region close to the Render
   region you'll choose.
2. Use a dedicated role for the application. Never point production at a development or
   test database.
3. Copy two connection strings, both with `sslmode=require`:
   - the **pooled** string, for the API's `DATABASE_URL` on Render;
   - the **direct (non-pooled)** string, for running migrations. Neon recommends direct
     connections for schema migrations.

## Step 2: Apply migrations (before each release that changes the schema)

> **Check before every release.** Run `migrate:status` against Neon: it lists what is pending.
> As last known, three migrations are pending (`20261026000000_case_insensitive_team_tag_names`,
> `20261027000000_sla_breach_markers_and_auto_close` and `20261031000000_invitation_lifecycle`).
> Apply pending migrations with this step before the API version that needs them starts.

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

> **SLA policy management** adds no migration: it uses the existing `SlaPolicy` and
> `SlaTarget` tables. It adds `GET`/`PUT /api/v1/sla-policy`, which the new `/sla` page calls,
> so deploy the API before the web app (the order below). A web app deployed first shows
> “Couldn’t load SLA targets” on `/sla` until the API catches up; nothing else is affected.
> Nothing is backfilled: organizations without a default policy get one when an admin first
> saves targets, and existing tickets keep their due dates.

**Release order** when a release changes the schema or the API's responses:

1. Apply the migrations (this step).
2. Deploy the API on Render (Step 3) and wait until `curl -i "$API/health"` returns `200`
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

If Render's Auto-Deploy is on, or Vercel builds every push, one push starts both at once:
deploy such releases by hand, in this order.

> **Never run any of these against production:** `pnpm db:seed`, `pnpm db:migrate` /
> `prisma migrate dev`, `prisma migrate reset`, `prisma db push`, `pnpm test:integration`,
> `pnpm test:e2e`. The integration suite **wipes** whatever `TEST_DATABASE_URL` points at,
> and E2E signs up throwaway users, so never set `TEST_DATABASE_URL` to a production
> string. The seed refuses `NODE_ENV=production`, but don't rely on that guard.

## Step 3: Render web service (the API)

Create a **Web Service** from `faiza-ijaz0/pulse-desk`, runtime **Node**, one instance.

| Setting           | Value                                                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Root Directory    | _(empty: the repository root)_                                                                                                  |
| Build Command     | `NODE_ENV=development npx --yes pnpm@11.21.0 install --frozen-lockfile && npx --yes pnpm@11.21.0 --filter @pulsedesk/api build` |
| Start Command     | `node apps/api/dist/server.js`                                                                                                  |
| Health Check Path | `/health`                                                                                                                       |
| Auto-Deploy       | Your choice. If on, remember migrations (step 2) must already be applied.                                                       |

Why the build command looks like that:

- `NODE_ENV=development` applies to the install step only, so pnpm installs the
  devDependencies the build needs (`tsx`, `esbuild`) even though the service's
  `NODE_ENV` is `production`.
- The install runs `prisma generate` (the `packages/db` postinstall). The build bundles the
  API and workspace packages into `apps/api/dist/server.js`. Third-party packages stay
  external and resolve from the installed `node_modules`.

Use `/health` for the health check, **not** `/health/ready`. Liveness doesn't touch the
database, so a Neon hiccup doesn't make Render restart a healthy process. `/health/ready`
requires the proxy secret anyway.

### Render environment variables

| Variable                            | Value                                                                                                                                                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                          | `production`                                                                                                                                                                                                                                |
| `NODE_VERSION`                      | `24` (matches `.nvmrc` and `engines`)                                                                                                                                                                                                       |
| `DATABASE_URL`                      | Neon **pooled** connection string (secret)                                                                                                                                                                                                  |
| `SESSION_SECRET`                    | Generated value (secret). Rotating it signs everyone out.                                                                                                                                                                                   |
| `SESSION_COOKIE_NAME`               | `__Host-pd_sid` (required in production)                                                                                                                                                                                                    |
| `SESSION_COOKIE_SECURE`             | `true` (required in production)                                                                                                                                                                                                             |
| `WEB_ORIGIN`                        | The exact public origin of the Vercel site, e.g. `https://<project>.vercel.app` or your custom domain, with no path or trailing slash. Comma-separate several.                                                                              |
| `TRUST_PROXY_HOPS`                  | `2` **provisionally** (Vercel's proxy + Render's load balancer). It is an assumption, not a verified value: measure it after deploying (see below).                                                                                         |
| `PROXY_SHARED_SECRET`               | Generated value (secret). Identical to the Vercel value.                                                                                                                                                                                    |
| `API_HOST`                          | `0.0.0.0`                                                                                                                                                                                                                                   |
| `API_PORT`                          | `10000`, or whatever `PORT` Render assigns. The API reads `API_PORT`, not `PORT`.                                                                                                                                                           |
| `LOG_LEVEL`                         | `info`                                                                                                                                                                                                                                      |
| `APP_VERSION`                       | Optional: the release tag or commit SHA (shown by `/health`).                                                                                                                                                                               |
| `RATE_LIMIT_GLOBAL_PER_MINUTE`      | Optional. Default **`300`**: requests per minute per client IP, for every request that passes the proxy-secret check (`GET /health` is exempt). Positive integer. Per-IP only if `TRUST_PROXY_HOPS` is right.                               |
| `SHUTDOWN_TIMEOUT_MS`               | Optional. Default **`10000`** (10 s): on `SIGTERM`/`SIGINT` (e.g. a Render redeploy or restart), how long in-flight requests get to finish before the process exits anyway. Positive integer. Keep it below Render's shutdown grace period. |
| `SLA_SWEEP_INTERVAL_SECONDS`        | Optional. Default **`60`**: how often the API records SLA breaches (0–3600; `0` turns the sweep off). It starts once the server is listening and stops on shutdown. Never runs with `NODE_ENV=test`.                                        |
| `SLA_SWEEP_BATCH_SIZE`              | Optional. Default **`100`** (1–1000): tickets per batch; a run reads at most 10 batches per SLA target and leaves the rest for the next run.                                                                                                |
| `AUTO_CLOSE_SWEEP_INTERVAL_SECONDS` | Optional. Default **`300`**: how often the API closes quiet solved tickets for organizations with auto-close on (0–3600; `0` turns it off). Same lifecycle as the SLA sweep; never runs with `NODE_ENV=test`.                               |
| `AUTO_CLOSE_BATCH_SIZE`             | Optional. Default **`100`** (1–1000): tickets per batch; a run reads at most 10 batches.                                                                                                                                                    |
| `SLA_PAUSE_GATE_ACTION`             | Optional. Default **`none`**. `activate` or `deactivate` runs once at startup, before the server listens (see "SLA pause gate" below). Idempotent. Leave `none` until the gate-aware release is the only one running.                       |

`SESSION_IDLE_TIMEOUT_MINUTES`, `SESSION_ABSOLUTE_TIMEOUT_DAYS`,
`RATE_LIMIT_AUTH_PER_15_MINUTES` and `RATE_LIMIT_ACCOUNT_PER_15_MINUTES` are also optional; their defaults are in `.env.example`. The API validates every variable at startup and
exits with a list of problems if any rule fails. It never prints the values.

`TRUST_PROXY_HOPS` decides which `X-Forwarded-For` entry becomes the client IP for rate
limiting and audit logs. Vercel sends the visitor's IP to the origin. Render's load
balancer is one more hop.

- If the value is **too low**, every visitor looks like a Vercel egress IP and shares one
  rate limit.
- If it is **too high**, a client-supplied `X-Forwarded-For` could choose its own IP.

Requests that skip Vercel never reach the rate limiter (they get the 403 first). The
rate-limit check in "Verify" below tells you which case you're in.

> **`TRUST_PROXY_HOPS=2` is provisional.** Render's documentation says its load balancer
> terminates TLS, but doesn't describe what it adds to `X-Forwarded-For`. The real number of
> proxies hasn't been observed. Until it has been measured on the deployed chain, don't rely
> on per-client-IP rate limiting or on client IPs in logs.
>
> **To measure it:**
>
> 1. From a machine whose public IP you know, send one request through Vercel:
>    `curl -i "$WEB/api/v1/auth/session" -H 'X-Request-Id: hops-check-1'`.
> 2. In Render's logs, find the `request completed` line with `"requestId":"hops-check-1"`
>    and read `req.headers["x-forwarded-for"]`. If no line has that ID (the proxy may not
>    pass it through), match on the time and `GET /api/v1/auth/session` instead.
> 3. Set `TRUST_PROXY_HOPS` to the number of addresses to the **right** of your IP in that
>    list, plus 1 (for the load balancer's own connection). Saving the variable restarts the
>    service.
> 4. Repeat with `-H 'X-Forwarded-For: 203.0.113.9'` added. If that address appears in the
>    chain, the count from the right must still land on your IP, not on `203.0.113.9`.
> 5. Confirm with the rate-limit check in "Verify after deploying" (step 6).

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

| Variable               | Value                                                                                                        | Environments |
| ---------------------- | ------------------------------------------------------------------------------------------------------------ | ------------ |
| `PULSEDESK_API_ORIGIN` | The Render service origin, e.g. `https://<service>.onrender.com`: `https://`, no path, **no trailing slash** | Production   |
| `PROXY_SHARED_SECRET`  | The same generated value as on Render. Mark it **Sensitive**.                                                | Production   |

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
3. Update it on Render. The service restarts, and requests from the current Vercel
   deployment are rejected from that moment.
4. Immediately redeploy Vercel (**Deployments → Redeploy** the current production
   deployment).
5. Run the `/api/v1/auth/session` checks from "Verify" below.

## Free-tier limitations

- **Render (free web service):**
  - It spins down after 15 minutes without inbound traffic. The next request wakes it,
    which takes about a minute.
  - Free instance hours are capped per workspace each month. When they run out, free
    services are suspended until the next month.
  - Free services can be restarted at any time, have an ephemeral filesystem, and can't
    scale beyond one instance. One instance is what this app needs for now.
  - Render's docs don't say whether a request that arrives during spin-up is held until
    the service is up or answered with an error/loading page. The web app handles both:
    it retries gateway errors and non-JSON interstitials. Vercel waits up to 120 seconds
    for an external origin before answering `502`.
- **Neon (free plan):** idle compute is suspended, so the first query after a pause is
  slower. Storage and compute are capped. Check the current limits on Neon's pricing
  page.
- **Vercel (Hobby plan):** for personal, non-commercial projects. Check Vercel's current
  terms and limits before relying on it.
- A **cold start** on the first visit after idling therefore shows _"Connecting to
  PulseDesk…"_ for up to about a minute. If the API still hasn't answered after the
  retries (≈ 45 s of waiting plus request time), the app shows _"PulseDesk isn't
  responding"_ with **Try again**. Sign-in forms submitted during a cold start may fail
  once with _"starting up or briefly unavailable"_. They are not resubmitted
  automatically.

## Verify after deploying

Replace `$WEB` with the Vercel origin and `$API` with the Render origin. Run the commands in
a shell where neither secret is set. None of these steps needs the secret.

**1. Direct access to Render is refused (except liveness):**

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
>   differs from Render's. Fix the variable on Vercel and redeploy.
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

**8. Cold start.** Leave the site idle for 20+ minutes, so Render spins down, then open
`$WEB/dashboard` while signed in.

- Expected: _"Connecting to PulseDesk…"_, then the dashboard, without a sign-in prompt.
- In **Network**, note what `/api/v1/auth/session` returned while the service was
  starting: a slow `200`, `502`/`503`/`504`, or an HTML page. A slow `200` (the request was
  held) is the best case.
- If the API answered with something else that isn't retried, record it and adjust
  `isTransientApiError` in `apps/web/src/lib/retry.ts`.

**9. Logs.** In Render's logs, request lines show `"x-pulsedesk-proxy-secret":"[REDACTED]"`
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
- [ ] Render's logs show "SLA breach sweep scheduled" and "Auto-close sweep scheduled" at
      startup, and no sweep errors afterwards.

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
- **Order:** roll back the web app first (Vercel: promote the previous deployment), then the
  API (Render: roll back to the previous deploy). The new web app validates the new API's
  responses strictly, so it can't run against an older API. Then repeat checks 2 and 4.
- **First release:** there is no previous version, so rolling back means taking the services
  offline (suspend the Render service, and pause or remove the Vercel deployment). The
  migrated database stays as it is.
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
   Render and restart (or redeploy) the current API, not the old one: only gate-aware code can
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

## What was verified locally

The following was run on a development machine. It is not a deployment.

- Format, lint and typecheck.
- Unit/component tests, including proxy-secret enforcement over every registered route,
  and retry/backoff with fake timers.
- Integration tests against local PostgreSQL.
- The Playwright E2E suite, with the API enforcing a proxy secret that only the
  `vite preview` proxy sent.
- Production builds, plus a check that the secret isn't in `apps/web/dist`.
- Static validation of `vercel.json`, described above.
- Manual `curl` checks against a locally running production build of the API.

Separately, the Neon production database was created and its first two migrations were
applied (`migrate status` was up to date at the time). Later migrations are applied per
release (Step 2). The Render service and the Vercel deployment still
have to be created from the dashboards and verified with the steps above.
