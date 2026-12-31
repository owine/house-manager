# House Manager

Self-hosted home information manager. See `superpowers/specs/2026-04-26-house-manager-design.md` for the full design and `superpowers/plans/` for implementation plans.

## Stack

- Next.js 16 (App Router, RSC) + TypeScript 7 (strict) — see [TypeScript toolchain](#typescript-toolchain)
- Auth.js v5 with Authelia OIDC (database session strategy via `@auth/prisma-adapter`)
- ZenStack 3 (Prisma's query API on Kysely) + Postgres 19 + pgvector; Prisma 7 CLI for migrations
- Meilisearch 1.42 (unified `house` index across items, vendors, notes, services, reminders, attachments)
- pg-boss 12 worker (reminders tick, notify, search-index sync, thumbnails)
- Biome 2 (lint + format), Vitest 4 (unit + integration via Testcontainers), Playwright (E2E with mock OIDC)

## Quick start (development)

```bash
cp .env.example .env
# Edit .env: set AUTH_SECRET, MEILI_KEY/MEILI_MASTER_KEY, and Authelia OIDC vars.
pnpm install
docker compose up -d db meilisearch
pnpm db:migrate           # creates the local DB schema on first run
pnpm dev                  # web (in one terminal)
pnpm worker:dev           # worker (in another)
```

The first run prompts for `pnpm exec lefthook install` to wire git hooks; subsequent commits run `biome check --staged` and `tsc --noEmit` automatically.

## Production (full stack via Docker Compose)

```bash
docker compose up -d --build
```

This brings up `db`, `meilisearch`, `web`, and `worker` from one built image.
Both roles run `next build`'s standalone output rather than the dev scripts —
the image ships no pnpm, so compose invokes tooling by explicit path instead
of `pnpm start` / `pnpm worker:start`:

- web: `sh -c "node_modules/.bin/prisma migrate deploy && node_modules/.bin/tsx prisma/seed.ts && exec node web/server.js"`
- worker: `node_modules/.bin/tsx worker/index.ts`

These two lines appear in four places: here, `docker-compose.yml`,
`scripts/smoke-image.sh`, and the production GitOps compose. Only the smoke
script's copy is under automated test (CI runs it against the real image on
every build), so treat that one as the reference and change all four together.

`node web/server.js` (not `next start`) is standalone's own server —
`next start` no longer exists in this image. `pnpm start` in the scripts
table below still runs `next start` and remains the right command for local
dev; it just isn't what production runs.

### Image tags and releases

CI publishes one multi-arch image (`linux/amd64` + `linux/arm64`) to
`ghcr.io/owine/house-manager`:

| Tag | Moves when | Use it for |
|---|---|---|
| `X.Y.Z` (e.g. `1.0.0`) | never; immutable once published | production pins |
| `X.Y`, `X` | a newer release in that series is published | auto-follow patches / minors |
| `latest` | a newer release is published | newest **release**, not main HEAD |
| `main` | every push to `main` | tracking unreleased main |
| `sha-<full 40-char sha>` | never (one per main commit) | a specific commit |

Image tags carry no `v`. `1.0.0` is the first release; there is nothing
earlier. Images from before releases existed carry the 7-character
`sha-<short>` tags CI used to push instead of `sha-<full>`, and can't be
released (step 3 below fails closed on them).

**Cutting a release** means publishing a GitHub Release whose tag is
`vX.Y.Z` on a commit on `main`, either by publishing the release-drafter draft
or with `gh release create vX.Y.Z --target main`. It must be published by a
person: a release published with `GITHUB_TOKEN` triggers no workflows.

The draft is refreshed on every push to `main` by
`.github/workflows/release-drafter.yml`, using the fleet's shared config
(`owine/renovate-config:/release-drafter.yml`). It sections and versions
merged PRs by the Conventional Commit type of the **PR title**: `feat` bumps
minor, `fix`/`perf`/`revert`/`deps` bump patch, a `!` in the title bumps
major, and `chore`/`ci`/`docs`/`test`/`refactor`/`build`/`style` are hidden. A
draft reading `_No user-facing changes._` exists only as a placeholder; don't
publish it.
`.github/workflows/release.yml` then:

1. rejects anything but a strict `vX.Y.Z` tag on a non-prerelease, on a commit
   on `main`;
2. waits up to 45 minutes for main's CI run on that commit and requires its
   `ci-pass` job to have succeeded (which covers the image publish);
3. finds that commit's `sha-<full>` image, walking back up to 50 commits to
   the nearest built ancestor if the commit had none;
4. **retags that digest** as `X.Y.Z`, plus `X.Y`, `X` and `latest` if this is
   the newest release in each series, then checks every tag resolves to the
   same digest.

Nothing is rebuilt, so a release is byte-for-byte the image that was
smoke-tested on main. The floating tags only move forward: re-running an old
release re-asserts its `X.Y.Z` and leaves `X.Y`/`X`/`latest` alone, and a
backport (`1.2.5` after `2.0.0`) moves `1.2` and `1` but not `latest`. An
existing `X.Y.Z` is never repointed at a different digest. A commit whose main
CI run was cancelled by a newer push can't be released; tag a later one.

Because the semver is applied after the build, **the running app can't know
its release version**. The footer, `/api/health`'s `sha` and the
Sentry/GlitchTip `release` all report the 7-character commit SHA from the
`GIT_SHA` build arg; map it to a release on the Releases page.
`package.json`'s `version` is not reported anywhere.

### Image layout

The runtime stage carries two separate `node_modules` trees, not one:

- `/app/web/node_modules` — Next's file-traced standalone bundle, copied from
  `.next/standalone`. Holds only what the web app actually imports, plus
  `public/` and `.next/static` (Next excludes both from standalone output by
  design, so the Dockerfile copies them in after `next build`).
- `/app/node_modules` — the full pruned-production pnpm tree, used by the
  worker (and by `prisma`/`tsx` at boot for both roles).

They're deliberately not merged: the layouts differ (traced vs. pnpm's
symlinked store) and merging them fails subtly. The hazard is that Node
resolves upward — a package missing from `web/node_modules` silently
resolves from `/app/node_modules` instead, so a gap in the standalone bundle
stays invisible until the sibling tree is later pruned. `scripts/smoke-image.sh`
probes `/` for a real dynamic render rather than just `/api/health`, because
health never exercises the React render path and the not-found page is a
build-time prerender served from disk.

`ENV HOSTNAME=0.0.0.0` and `ENV PORT=3000` are set in the runtime stage
because standalone's `server.js` binds localhost by default, which would
leave the `HEALTHCHECK` curl (and everything outside the container) hitting
nothing.

The runtime stage is built on plain `alpine`, not `node:alpine`. Only the
`node` binary is copied in, from the same `node` digest the build stages use,
so there is no npm, npx or `docker-entrypoint.sh` in the image, and no `node`
user (the container runs as root, as before). If a deployment sets
`user: node` by name, switch it to a numeric uid.

### Health endpoints

| Endpoint | Served by | Contract |
|---|---|---|
| `/api/health` | **both** web and worker, on port 3000 | Container health. Postgres unreachable → 503. Meilisearch unreachable → still 200, reported in `checks.meilisearch`. The worker additionally reports 503 when its queue heartbeat goes stale. Web's body is `{ status, sha, checks }`; `sha` is the build's 7-char commit (see [Image tags and releases](#image-tags-and-releases)). |
| `/api/health/ready` | web only | Strict readiness — db *and* meilisearch must both answer. |

The Dockerfile `HEALTHCHECK` probes `/api/health`. Both roles run from the same
image and both bind 3000; there is no collision because each container has its
own network namespace, which is what lets a single `HEALTHCHECK` line be correct
for both without role detection or an extra env var.

Meilisearch is deliberately non-fatal: search is eventually consistent by design
(`enqueueSearchIndex` swallows its errors and the nightly `search.reindex`
rebuilds the index), so a Meilisearch outage degrades search rather than marking
a container unhealthy — and the worker keeps running through it.

**Docker only probes running containers.** A container that crash-loops during
boot never leaves `starting` and never reports `unhealthy`, so alerting must
treat *anything other than `healthy`* as down. Waiting for `unhealthy` will miss
exactly the failure this healthcheck was added for.

For local development, `pnpm dev` and `pnpm worker:dev` both want port 3000 on
one host. Set `WORKER_HEALTH_PORT` (see `.env.example`) to move the worker's
health server aside. Containers leave it unset.

## Environment variables

Validated at startup by `lib/env.ts` (Zod). The app fails fast on first `getEnv()` call if any required var is missing or malformed.

### Required at runtime

| Var | Constraint | Notes |
|---|---|---|
| `DATABASE_URL` | URL | Postgres connection string |
| `AUTH_SECRET` | ≥ 32 chars | Auth.js session signing key (`openssl rand -base64 32`) |
| `AUTH_OIDC_ISSUER` | URL | Authelia issuer URL |
| `AUTH_OIDC_CLIENT_ID` | non-empty | OIDC app id |
| `AUTH_OIDC_CLIENT_SECRET` | non-empty | OIDC app secret |
| `MEILI_HOST` | URL | e.g. `http://meilisearch:7700` |
| `MEILI_KEY` | non-empty | Meilisearch API key |
| `FILES_DIR` | non-empty | Attachment storage path; mounted as a volume in compose |
| `WEB_PUSH_VAPID_PUBLIC_KEY` | non-empty | Web Push (generate with `pnpm dlx web-push generate-vapid-keys`) |
| `WEB_PUSH_VAPID_PRIVATE_KEY` | non-empty | Web Push private key (pair with public above) |
| `WEB_PUSH_CONTACT_EMAIL` | `mailto:` prefix + valid email | e.g. `mailto:admin@example.com` |
| `FORWARDEMAIL_API_KEY` | non-empty | Reminder email delivery |
| `FORWARDEMAIL_FROM_ADDRESS` | non-empty | Sender address. A bare `reminders@example.com` is sent as `"House Manager" <reminders@example.com>`; write `Name <addr>` to choose a different display name |

### Optional

| Var | Default | Notes |
|---|---|---|
| `NODE_ENV` | `development` (Zod) / `production` (set by Dockerfile in built image) | |
| `APP_URL` | unset | Used for absolute links in emails / push payloads |
| `BACKUP_HEARTBEAT_URL` | unset | Worker. http(s) URL the nightly backup GETs after each validated dump, never after a failure, e.g. a HetrixTools Cron Job monitor. See [backups.md § Monitoring](backups.md#monitoring) |
| `REMINDERS_TICK_HEARTBEAT_URL` | unset | Worker. http(s) URL GETed after each `reminders.tick` run (every 5 min) that completes, never after a failure. See [observability.md § Dead-man monitors](observability.md#dead-man-monitors) |
| `SEARCH_REINDEX_HEARTBEAT_URL` | unset | Worker. GETed after each nightly `search.reindex` run that submits the rebuild to Meilisearch without throwing. It does not wait for Meilisearch to finish indexing, so it proves the job ran, not that the index is populated |
| `SENTRY_DSN` | unset | Web server + worker error reporting. See [observability.md](observability.md) |
| `SENTRY_BROWSER_DSN` | unset | Browser error reporting. Read per request and rendered into the page; not a build-time var. See [observability.md](observability.md) |
| `AUTH_URL` | unset | Consumed by Auth.js itself (not in the Zod schema). Set when fronted by a reverse proxy that needs an explicit base URL |

### Set automatically by the Docker image

You don't pass these at runtime — they're baked into the image at build time.

| Var | Source | Notes |
|---|---|---|
| `NODE_ENV=production` | Dockerfile `ENV` | |
| `NEXT_TELEMETRY_DISABLED=1` | Dockerfile `ENV` | |
| `GIT_SHA` | `--build-arg GIT_SHA=...` | Server-side commit SHA. CI passes `${{ github.sha }}`; local builds default to `unknown`. Mirrors `org.opencontainers.image.revision` label |
| `NEXT_PUBLIC_GIT_SHA` | same `--build-arg` | Build-time only; inlined into the client JS bundle when any source file reads `process.env.NEXT_PUBLIC_GIT_SHA` |

### Compose-only (consumed by the `db` and `meilisearch` services, not the app)

| Var | Used by |
|---|---|
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | `db` service. The app reads `DATABASE_URL` instead |
| `MEILI_MASTER_KEY` | `meilisearch` service. The app reads `MEILI_KEY` |

## Scripts

| Script | What it does |
|---|---|
| `pnpm dev` | Next.js dev server (turbo-prepended) |
| `pnpm build` | Production Next.js build |
| `pnpm start` | Run the production build locally (`next start`); the shipped image runs `node web/server.js` instead — see [Production](#production-full-stack-via-docker-compose) |
| `pnpm worker:dev` / `pnpm worker:start` | Run the worker via tsx |
| `pnpm lint` / `pnpm lint:fix` / `pnpm format` | Biome |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm test:unit` | Vitest unit + lib tests |
| `pnpm test:integration` | Vitest + Testcontainers (real Postgres + Meilisearch) |
| `pnpm test:e2e` | Playwright E2E with mock OIDC |
| `pnpm verify` | lint + typecheck + test:unit (run before pushing) |
| `pnpm db:generate` | Regenerate `lib/zenstack` from `prisma/schema.prisma` (ZenStack; commit the result) |
| `pnpm db:migrate` / `db:deploy` | Prisma Migrate |
| `pnpm db:seed` | Seed the categories and system user, plus demo parts (`--demo`; the production boot runs the seed without it) |

## TypeScript toolchain

`package.json` carries a single, plain TypeScript entry:

```jsonc
"typescript": "7.x.y"   // the Go port; owns bin `tsc`. Exact version: package.json
```

`tsc` runs in two places: `pnpm typecheck` (`tsc --noEmit`), and `next build`, which spawns
the same binary. No first-party code imports a TypeScript JS API, old or new.

### What JS API TypeScript 7 has

TypeScript 7.0 shipped no JavaScript API. 7.1 added one, but it is **not** the TS 6 API:

| | TS 6 | TS 7.1 and later |
|---|---|---|
| Import | `import ts from 'typescript'` | `typescript/sync` or `typescript/async` (compiler client), `typescript/ast`, `typescript/fs`, and others |
| Bare `typescript` import | the whole API | only `version` and `versionMajorMinor` |
| `lib/typescript.js` | present | absent |
| Where the compiler runs | in your Node process | in a native Go process; most calls cross a process boundary |
| Entry point | `ts.createProgram(...)` | `new API()`, then `api.createProgram(...)` or `api.createSnapshot(...)` |
| Cleanup | garbage collector | explicit: `using`, `api.close()`, `program.dispose()` |

Many names carry over, but signatures differ and some TS 6 APIs are deliberately omitted
(`BuilderProgram`, for one), so moving a tool across is a port.

**Is it stable?** The 7.1 release is, and its
[announcement](https://devblogs.microsoft.com/typescript/announcing-typescript-7-1/) marks
only `typescript/wasm` as experimental. It makes no compatibility promise for the API
itself. The closest thing is the team's plan from the 7.1 beta
([microsoft/TypeScript#64709](https://github.com/microsoft/TypeScript/issues/64709)): keep
API changes backward compatible through 7.x for users of the supplied client, with watch,
incremental and solution-builder APIs not yet stable. As of 2026-12-22 the full API guide
is still an open PR
([microsoft/TypeScript#65981](https://github.com/microsoft/TypeScript/pull/65981)).

### Don't set `experimental.useTypeScriptCli: false`

The flag defaults to `true`. Setting it to `false` makes Next load the TS 6 API from
`typescript/lib/typescript.js`. Next looks for that file, not for the new exports, so the API
added in 7.1 doesn't help. Tested 2026-12-22 on Next 16.5 with TypeScript 7.1:

- `next build` compiles, then exits 1 at "Running TypeScript":

  ```
  TypeScript <version> does not provide the compiler API required by Next.js. Set experimental.useTypeScriptCli back to true in your Next.js config to use the TypeScript CLI, or install TypeScript 6 instead.
  ```

- `next dev` prints "Ready", then logs the same message as an unhandled rejection. The
  process stays up, so the log is the only sign.

Next's own docs still say TypeScript 7's JavaScript API is "unavailable". Read that as the
TS 6 API.

### If a dependency needs the TS 6 API

Nothing installed does. Every package once named as a consumer, re-checked 2026-12-22:

| Claimed consumer | Reality |
|---|---|
| Next.js | runs the `tsc` CLI, and loads `next.config.ts` through SWC (or Node's type-stripping, when enabled) |
| Prisma | `typescript` is an *optional* peer; the CLI imports it only to read `version`, and tolerates its absence |
| `@auth/prisma-adapter` | declares no `typescript` dependency or peer |
| shadcn | uses `ts-morph` → `@ts-morph/common`, which bundles its own TypeScript 6 |

If one ever does, add the shim under its own alias
(`"@typescript/typescript6": "npm:@typescript/typescript6@6.x.y"`) rather than downgrading the
`typescript` entry.

### History: why this used to be two aliased entries

Until Next 16.3 the repo installed TypeScript 6 and 7 side by side:

```jsonc
"@typescript/native": "npm:typescript@7.0.2",       // the Go port; owned bin `tsc`
"typescript": "npm:@typescript/typescript6@6.0.2",  // shim re-exporting the TS 6 JS API
```

TypeScript 7.0, the Go rewrite, shipped no JavaScript API at all. Next.js 16.2 and earlier
loaded `next.config.ts` through the TS 6 API, so a plain bump to `typescript@7` built fine
locally but killed the dev server (`"It looks like you're trying to use TypeScript but do
not have the required package(s) installed"`) and timed out the Playwright `webServer`.
See PR #281 for the failure and #290 for the split.

The split bought back the speed (`pnpm typecheck` 7.78s → 1.29s) by letting `tsc` resolve
to TS 7 while `import ... from 'typescript'` still resolved to a TS 6 API.

### History: what changed in Next 16.3

Next added `experimental.useTypeScriptCli` (vercel/next.js#95639) specifically to support
TypeScript 7, which had no JS API at the time, and made it the default in #96497. Two
consequences:

- `next build` runs the project-local `tsc` **binary** instead of loading the JS API. The
  old caveat that `next build` re-typechecked against TS 6 (~13s) no longer applies — the
  whole toolchain is now TS 7.
- `next.config.ts` is no longer loaded through the TS API.

That removed the last reason for the split, and issue #388 (PR #391) collapsed it.

### History: reading an old CI failure

Between Next 16.3 landing and PR #387, CI failed with the *same* missing-package error and
120s `webServer` timeout as the #281 breakage — but no alias had been collapsed. Two
different causes, one symptom:

| Cause | Tell |
|---|---|
| aliases collapsed on Next ≤16.2 (#281) | `typescript` resolves to TS 7; Next wants the TS 6 JS API |
| Next 16.3 default vs. the shim (#387) | aliases intact; Next probes `typescript/bin/tsc`, the shim ships `bin/tsc6` |

The shim renamed its binary to `tsc6` so it wouldn't fight a co-installed TS 7 over
`.bin/tsc` — which is exactly what made it invisible to 16.3's CLI probe. A real
`typescript@6` would have been unaffected. #387 held the line with
`experimental.useTypeScriptCli: false`; issue #388 (PR #391) removed both that flag and the
aliases together.

## Reminder webhooks

Any reminder or chore can expose an inbound completion webhook: open the
reminder, **Webhook → Enable webhook**, and copy the URL. It is shown once;
only a hash is stored, so a lost URL means **Regenerate**.

`POST <APP_URL>/api/reminders/hooks/<token>` with an optional JSON body
`{"notes": "…"}` (`null` or empty means no notes; bodies over 16 KiB are
rejected) completes every target as of today (house timezone), attributed to
whoever enabled the webhook. A second call on the same house day is a no-op
(`{"ok": true, "alreadyCompleted": true, "nextDueOn": …}`). Success is
`{"ok": true, "completed": <n>, "nextDueOn": "YYYY-MM-DD" | null}`; `nextDueOn`
is `null` for one-time reminders. Responses: 200, 400 (bad body), 404 (unknown or
revoked token, or its creator no longer owns the reminder), 409 (reminder
paused or has no targets), 413 (body over 16 KiB).

The token can go in the path, as above, or in a header:
`POST <APP_URL>/api/reminders/hooks` with `Authorization: Bearer <token>`.
Both behave identically. The header form keeps the token out of every URL,
which matters because reverse-proxy access logs record request paths, and Home
Assistant logs the full URL of a failed call (the app's own logs and Sentry
mask the token either way). A missing or malformed `Authorization` header gets
401 with a `WWW-Authenticate: Bearer` challenge; a well-formed but unknown token
gets the same 404 as the path form.

If the person who enabled the webhook is later removed from the reminder's
notify list, calls 404 and the card shows an **Inactive** warning; Regenerate
re-enables it.

Home Assistant, header form (the card generates this, names included, from the
reminder title):

```yaml
# secrets.yaml
house_manager_water_main_valve: "Bearer <token>"

# configuration.yaml
rest_command:
  complete_water_main_valve:
    url: https://hm.example/api/reminders/hooks
    method: POST
    headers:
      authorization: !secret house_manager_water_main_valve
    content_type: application/json
    payload: '{"notes": {{ (notes | default("")) | to_json }}}'
```

Call it from the automation's success branch:
`action: rest_command.complete_water_main_valve` with `data: { notes: "Closed in 11s" }`.

## Further docs

- [`docs/TESTING.md`](TESTING.md) — test tiers, decision matrix, per-feature checklist, `@critical` policy, coverage floor.
- [`docs/observability.md`](observability.md) — logging (Pino), error reporting (Sentry/GlitchTip), dead-man monitors, source maps.
- [`docs/backups.md`](backups.md) — pg_dump backups, the dead-man monitor, and the restore runbook.

## Architecture notes

- **Auth gate**: every page and `generateMetadata` under `app/(app)/` calls `requireUser()` / `requireAdmin()` (`lib/auth-guard.ts`) as its first statement. The group layouts redirect as well, but a layout is not an auth boundary — Next renders layout and page segments in parallel, so an ungated page still serializes its data into the response. `tests/unit/app-auth-gate.test.ts` enforces the gate. Protected routes must live under the `(app)` route group. `middleware.ts` was removed in Task 12 due to an Auth.js v5 JWE-vs-database-session incompatibility, so there is no URL-level gate.
- **Worker**: runs via `tsx` directly in both dev and prod (no compile step). Avoids the path-alias / ESM-extension friction between tsc-emitted JS and Node ESM.
- **Env validation**: `lib/env.ts` exports a lazy `getEnv()` (Zod-validated). Eager validation would break tests on import; the lazy pattern fails fast at first call but doesn't fire during module load.
- **Dependency pinning**: exact-pinned (`x.y.z`, no range prefix), including `engines` and `packageManager`; `pnpm-workspace.yaml` enforces `savePrefix: ""`. Renovate (`renovate.json`, extending `github>owine/renovate-config`) drives updates with `rangeStrategy: pin`, and owns the release-age soak — pnpm's `minimumReleaseAge` is deliberately unset to avoid double-gating.
- **Commit signing**: SSH signing via 1Password's `op-ssh-sign` is enabled; `commit.gpgsign=true` in repo config.

## Plans status

- [x] Plan 1: Foundation
- [x] Plan 2a: Core CRUD entities
- [x] Plan 2b: Attachments / file uploads
- [x] Plan 2c: Attachment links
- [x] Plan 3: Reminders, Web Push, email, iCal feed
- [x] Plan 4a: Find — Meilisearch keyword search
- [x] Plan 4ab: UI redesign — design system, navigation, page templates
- [x] Plan 4b: Suggest — AI structured generation
- [x] Plan 4c: Ask — RAG over user documents + OCR (pgvector + Voyage + Tesseract.js)
- [x] Plan 5a: Observability (Pino + Sentry)
- [x] Plan 5b: Reliability (pg-dump backup, notify-log sweep, missed-tick recovery)

Organically shipped alongside the numbered plans:
- [x] Systems: System entity + multi-target events + multi-vendor links
- [x] Inbox: inbound email ingestion + classify + auto-stub draft service records
