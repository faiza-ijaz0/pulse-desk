# Dependency security

How PulseDesk keeps third-party packages patched, and the record of every advisory that is
overridden or accepted rather than fixed by an ordinary upgrade.

## Automation

- **CI audit** (`.github/workflows/ci.yml`, job `audit`): `pnpm audit --prod --audit-level high`
  fails on a high or critical advisory in a production dependency. It is a separate job, so a
  newly published advisory fails the audit, not the build and tests.
- **Dependabot** (`.github/dependabot.yml`): weekly pull requests for npm (patch and minor
  updates grouped; each major on its own) and for GitHub Actions. Nothing is merged
  automatically.
- **CodeQL**: GitHub's code scanning **default setup** (Settings → Code security) analyzes the
  JavaScript/TypeScript sources and the GitHub Actions workflows. Its query suite and triggers
  are configured there, not in this repository. The repository is public (checked 2026-12-05),
  so code scanning needs no GitHub Advanced Security licence. Don't add a CodeQL workflow while
  default setup is on: GitHub rejects uploads from such "advanced" configurations, which is why
  the former `.github/workflows/codeql.yml` was removed.

## Policy

- Prefer an ordinary upgrade within the current major. Read the changelog first; note anything
  that changes behaviour the app relies on.
- A major upgrade is its own change, never part of a security sweep.
- When a fix is only available in a version a dependency's own range allows but the lockfile
  doesn't pick, use a **scoped override** in `pnpm-workspace.yaml` (`overrides`), matching the
  vulnerable versions only. Remove it once the parent package ships the fix.
- An advisory is **accepted** (listed in `auditConfig.ignoreGhsas`) only with a write-up below:
  why it can't be fixed now, why it doesn't reach PulseDesk's runtime, and when to revisit.
  Never add an entry to make CI pass without that.

## Review of 2026-12-05

`pnpm audit --prod` before the review: 1 critical, 8 high, 4 moderate, 2 low.

### Fixed by upgrades (changelogs reviewed)

| Package                                           | Change           | Advisories fixed                                                                          | Notes                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prisma`, `@prisma/client`, `@prisma/adapter-pg`  | 7.10.0 → 7.10.1  | `mysql2` (GHSA-3f6p-5ww8-9rcr, GHSA-rgwj-5xj2-c3m3), `deepmerge-ts` (GHSA-ggr8-5vv4-36mx) | Patch release. Runtime change: nested `$transaction` no longer mutates a reused options object (PulseDesk passes inline literals). `migrate diff` refuses a shadow URL equal to the main URL (PulseDesk configures none). `mysql2` is a Prisma CLI dependency, never used with PostgreSQL. |
| `react-router`                                    | 8.4.0 → 8.5.3    | GHSA-2rq8-3rm6-2w8f, GHSA-qhgm-jj2j-75wj                                                  | Both concern server rendering / the framework's turbo-stream protocol, which this library-mode SPA doesn't use; upgraded anyway. Behaviour changes in 8.5.x touch `href()`, `matchPath`, view transitions, `useBlocker` and `<Link download>`, none of which the app uses.                 |
| `body-parser` 2.3.0 → 2.4.0, `qs` 6.16.0 → 6.17.x | lockfile refresh | GHSA-27r3-jxmh-p828, GHSA-6pq8-jhm2-2vcw                                                  | Within Express 5.3.0's declared ranges.                                                                                                                                                                                                                                                    |

### Fixed by scoped overrides

| Override                                       | Advisories                                                                                                                                       | Reached through                                                                                                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cross-spawn@>=7.0.0 <7.1.1` → `^7.1.2`        | GHSA-ghv9-86vm-4v8m (critical), GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f                                                                         | `prisma` › `@prisma/dev` › `foreground-child` (`^7.0.6`). Windows-only; Prisma CLI only.                                                                                               |
| `fast-uri@>=3.0.0 <3.1.9` → `^3.1.9`           | GHSA-w74x-v6f9-j3xg, GHSA-xhq7-xmqj-769h, GHSA-wjr9-j795-jxcr, GHSA-333x-w4r6-6crp                                                               | `prisma` › `@prisma/dev` › `@prisma/streams-local` › `ajv` (`^3.0.1`). Prisma CLI only.                                                                                                |
| `undici@>=8.0.0 <8.12.2` → `^8.12.2` (dev)     | eight advisories incl. GHSA-xjj6-f33q-929c                                                                                                       | `vitest`'s `jsdom` test environment. Tests only.                                                                                                                                       |
| `mysql2@<3.25.0` → `3.25.0` (added 2026-12-22) | GHSA-f763-mv98-7rv9 (high, SQL injection under the `NO_BACKSLASH_ESCAPES` SQL mode); vulnerable `<= 3.24.6`, first patched stable release 3.25.0 | `prisma` 7.10.1, which pins `mysql2` **exactly** to 3.24.4; no Prisma 7 release fixes it. Prisma CLI only: Studio's MySQL adapter, never used with PostgreSQL. The API never loads it. |

Each override stays inside the parent's declared range, so no package receives a version it
doesn't claim to support, with one exception: `mysql2`. Prisma pins it exactly, so any fix is
outside that pin. 3.25.0 is a minor release whose changelog lists no breaking change, and the only
code that loads it here is Prisma Studio's MySQL adapter, which PulseDesk never runs. Unlike
`effect` (accepted below), which every Prisma command loads, overriding it is safer than keeping
the advisory. Remove the override once Prisma ships a fixed `mysql2`.

### Accepted (reviewed, revisit on the next Prisma release)

| Advisory                          | Package         | Why it is accepted                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GHSA-7589-6fvf-x4pw (high, ReDoS) | `effect` 3.20.0 | Pinned **exactly** by `@prisma/config` 7.10.1, so no in-range fix exists; overriding an exact pin to another minor is riskier than the advisory. It is reachable only through the Prisma **CLI** reading `prisma.config.ts` at migrate/generate time, with repository-controlled input. The API process never loads it. `pnpm audit` lists it because `@prisma/client` declares `prisma` as a peer dependency. |

### Remaining, development only

| Advisory                                            | Package            | Status                                                                                                                                                                               |
| --------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4 (moderate) | `minimatch` 10.2.6 | Via `typescript-eslint` (lint only, repository-controlled globs). The fix is in minimatch 11, a major outside the parent's range; wait for `typescript-eslint` to move (Dependabot). |

After the review: `pnpm audit --prod --audit-level high` passes with the one accepted advisory;
the full audit lists only the two development-only `minimatch` advisories (plus the accepted one).
