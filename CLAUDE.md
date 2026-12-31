# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

House Manager — a self-hosted home information manager. Next.js 16 (App Router, RSC) +
ZenStack 3 / Postgres 19 + pgvector, Meilisearch, and a pg-boss worker.

Full docs live in [`docs/README.md`](docs/README.md) (stack, env vars, production),
[`docs/TESTING.md`](docs/TESTING.md), [`docs/observability.md`](docs/observability.md),
and [`docs/backups.md`](docs/backups.md). This file covers only what isn't visible from
the code itself.

## Commands

```bash
pnpm dev                  # web dev server
pnpm worker:dev           # worker (separate terminal; tsx, no build step)
docker compose up -d db meilisearch   # prerequisite infra for dev/test

pnpm verify               # lint + typecheck + test:unit — run before pushing
pnpm lint                 # biome check . && lint:tokens && lint:worker-graph && lint:knip
pnpm lint:fix             # biome autofix
pnpm typecheck            # tsc --noEmit (TS 7)

pnpm test:unit            # tests/unit + e2e helpers + lib + worker + components + app (mocked)
pnpm test:integration     # tests/integration — real Postgres via Testcontainers
pnpm test:e2e:local       # full Playwright suite w/ env wrapper + mock OIDC
pnpm test:local           # umbrella pre-merge: unit → integration → e2e → coverage floor

pnpm db:generate          # regenerate lib/zenstack from schema.prisma; commit the result
pnpm db:migrate           # prisma migrate dev
pnpm db:seed              # includes demo rows (--demo); prod boot runs the seed without it
```

Use `pnpm` — never `npx`/`npm`. They emit pnpm-config warnings and bypass resolution.

**Running a single test:**

```bash
pnpm exec vitest run lib/reminders/recurrence.test.ts     # one file
pnpm exec vitest run lib/reminders -t "monthly weekday"   # by test name
pnpm test:e2e:local tests/e2e/signin.spec.ts              # one Playwright spec
```

Note `pnpm test:unit` and `pnpm test:integration` both pass directory args, so
appending a path *widens* the run rather than narrowing it — invoke `vitest`
directly for a single file:

```bash
pnpm exec vitest run tests/integration/notify-job.test.ts   # one integration file
```

**CI vs local.** CI runs a lean gate: lint, typecheck, migrate-check, unit, integration,
and only `@critical` e2e. Secret scanning is the GitGuardian App's required PR check,
not a CI job: it scans PR heads only, so main pushes get no scan of their own (every
main commit arrives through a scanned PR). The **full** e2e suite and the coverage floor are
your responsibility via `pnpm test:local`. Coverage is enforced once, in a dedicated
`coverage` job that merges the unit + integration blobs — neither subset clears the floor
alone, so never "fix" a red coverage job by lowering a threshold in `vitest.config.ts`.
The floor only ratchets up.

CI's `lint` job covers more than `pnpm lint`: before the install it also runs hadolint on
both Dockerfiles and arbitre on the GitHub Actions workflows. arbitre is **not** part of
`pnpm lint` or `pnpm verify`, so run it yourself after touching `.github/workflows/`:

```bash
uvx arbitre@3.2.0 --profile correctness
```

Keep that exact spelling: Renovate tracks only `uvx arbitre@X.Y.Z`, and bumps it together
with the Action. Have `shellcheck` installed, because without it the local command skips the
`run:` script checks and still passes. CI passes `--shellcheck=shellcheck` so that a missing
shellcheck fails there instead; don't drop that argument. zizmor (`zizmor.yml`) is a
separate, security-focused check.

## Architecture

**The database client is ZenStack 3, called `prisma`.** It keeps Prisma's query API, so
Prisma's docs apply to queries. `prisma/schema.prisma` is the one schema: the Prisma 7 CLI
runs migrations from it, and `pnpm db:generate` turns it into `lib/zenstack/` (committed,
never edited; CI's `migrate-check` fails when it is stale). What differs from Prisma:

- Import row and enum types from `@/lib/zenstack/models`, input types from
  `@/lib/zenstack/input`, `DbNull`/`JsonValue` from `@zenstackhq/orm`, and `sql` from
  `@zenstackhq/orm/helpers` (`sql.join` takes a fragment as separator, not a string).
- Money columns accept only a `Decimal` on write: wrap the value in `toDecimal`
  (`lib/decimal.ts`). `_sum` and friends return a plain `number`.
- Errors have no `P20xx` codes. Use `isUniqueViolation` / `isFkViolation`
  (`lib/db-errors.ts`).
- Interactive transactions have no timeout (Prisma's was 5 s).
- Never order a *nested* list by a related record's field
  (`serviceRecordTargets: { orderBy: { serviceRecord: { performedOn: 'desc' } } }`): ZenStack
  3.10.5 drops that key. Sort in JS with `newestFirst` (`lib/newest-first.ts`). And give every
  list read an `orderBy`; without one the order differs from Prisma's.
- `contains` treats `%` and `_` literally; in Prisma they were wildcards.
- Never run `zen migrate` or `zen db`; they are not wired to our migrations.

`lib/db-client.ts` builds every client, tests and seed included. It reads `timestamp` and
`date` as UTC, strips row values from database errors, and survives a dropped connection.
Don't construct a client any other way.

**Feature-module convention.** Every domain follows the same triple under `lib/<feature>/`:

| File | Contains |
|---|---|
| `schema.ts` | Zod only. `create<X>Schema`, `update<X>Schema = create.partial().extend({ id })`, `Create<X>Input` type. Colocated `schema.test.ts`. |
| `queries.ts` | Read-only database queries. **No `'use server'`, no `auth()`.** Takes `ListParams` from `@/lib/url-params`, returns `{ <plural>, total }`. |
| `actions.ts` | `'use server'` mutations. |

There is no `types.ts` and no barrel `index.ts`. Server components import `queries.ts`
directly — there is no fetch-to-own-API layer.

**`.partial()` does not strip `.default()`.** `updateItemSchema.safeParse({ id, name })`
returns `metadata: {}`; `updateVendorSchema.safeParse({ id, name })` returns `tags: []`.
Defaults are resurrected on fields the caller never mentioned, so a *partial* patch
overwrites them — and a guard like `if (metadata !== undefined)` does not save you,
because an injected `{}` is defined.

Nothing sends a partial patch today (the forms send every field, and the chat apply
path writes via `prisma.item.update` directly), so this is a live trap rather than a
live bug. If you write a narrow action, build the update schema from a defaults-free
core instead — `lib/parts/schema.ts` does exactly that and explains why.

**`z.string().url()` is not a safety check.** It accepts `javascript:`, `data:` and
`ftp:` — it validates URL syntax, not scheme. Any user-supplied URL rendered into an
`href` must use `httpUrlSchema` from `lib/http-url.ts`.

**Server-action skeleton** (`lib/items/actions.ts` is canonical). Deviating from this
shape is a review finding:

```ts
'use server';
export async function createItem(input: unknown): Promise<ActionResult<{ id: string }>> {
  const session = await auth();
  if (!session?.user) return { ok: false, formError: 'Unauthorized' };   // never throw

  const parsed = createItemSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, fieldErrors: parsed.error.flatten().fieldErrors as Record<string, string[]> };
  }

  const item = await prisma.item.create({ data: ... });
  await enqueueSearchIndex('item', item.id, 'upsert');   // side effects: never fatal
  await enqueueEmbed('ITEM', item.id);

  revalidatePath('/items');
  revalidatePath('/dashboard');
  return { ok: true, data: { id: item.id } };
}
```

The parameter is always `input: unknown` — never `FormData`. `ActionResult` is the
three-line union in `lib/result.ts`; extend it with a bespoke union only when a caller
must branch on a structured payload rather than a message (see `lib/vendors/actions.ts`
`TryDeleteVendorResult`).

**Forms.** `'use client'` + react-hook-form + `zodResolver` on the shared server schema,
`useTransition` for pending state. `useActionState` is used nowhere. The action is
**injected as a prop** by the server page, not imported by the client component — one
component serves create and edit, distinguished by `defaultValues?.id`. Server field
errors are merged back into RHF via `applyActionFieldErrors` (`lib/forms/helpers.ts`);
form-level errors go to `root`; toasts via `sonner`. Type form values as
`z.input<typeof schema>`, not `z.infer`, so `.default()`/`.coerce` fields line up.

**Worker.** `lib/queue.ts` holds the `Queue` const object — the single source of truth
for all 13 queue names, and pg-boss 10+ requires `createQueue` before any `send`/`work`.
All `boss.work(...)` registration lives in one `main()` in `worker/index.ts`; there is
no auto-discovery. **Adding a job means three edits**: a `Queue` entry, a job module
under `worker/jobs/`, and an import + `boss.work` block in `worker/index.ts`.

Ticks: `reminders.tick` and `notify-log.sweep` every 5 min, `digest.tick` every 30 min,
`chore-auto-complete.tick` hourly, `search.reindex` and `pg-dump` daily at 03:00 UTC,
`embed.backfill` daily at 03:30 UTC (and at every boot).

Retry policy is per queue in `QUEUE_POLICY` (`lib/queue.ts`); unlisted queues run on
pg-boss defaults (2 retries, no delay). `createQueue` is `ON CONFLICT DO NOTHING`, so a
policy reaches an existing database only through the `updateQueue` call beside it.

The worker runs under `tsx` in dev *and* prod — no compile step, deliberately (avoids
path-alias/ESM-extension breakage from tsc-emitted JS). The `@/` alias is resolved at
runtime from `tsconfig.json`, which is why the Dockerfile copies it into the **runtime**
stage; removing that COPY breaks the worker at boot, not at build. `initWorkerSentry()`
must run before `main()` calls `getBoss()` (`lib/queue.ts`'s `boss.on('error')` reports
through it), which is why it sits at module top level; the import's position is
irrelevant, since ESM evaluates every import first. Worker uses `@sentry/node`, web uses
`@sentry/nextjs`. What both share (the `Sentry.init` options and the Pino → Sentry
bridge) lives SDK-free in `lib/observability/`: never import either SDK from there.

**Nothing the worker imports may live outside the runtime image.** The same runtime alias
resolution cuts the other way: the runtime stage copies `worker/`, `lib/`, `prisma/`,
`auth.config.ts` and `tsconfig.json` — *not* `components/` or `app/`. So a single import
of `@/components/…` from anywhere in `lib/` crashes the container at boot with
`ERR_MODULE_NOT_FOUND` while `tsc --noEmit`, `next build` and every unit test stay green
— they all resolve against the full source tree. This took the worker down for five days
(#333 added `lib/embedding/canonicalize.ts` → `@/components/parts/kind-labels`); the web
container stayed healthy the whole time, so the only symptom was scheduled jobs quietly
not running. `pnpm lint:worker-graph` now walks the transitive graph from
`worker/index.ts` and checks each hop against the Dockerfile's own COPY lines. Shared
code belongs in `lib/` — that is the layer both sides already depend on.

**The runtime image carries two dependency trees.** `/app/web/node_modules` is
Next's file-traced standalone bundle (web only; under pnpm it reproduces its own
`.pnpm` symlink structure, with relative links that stay inside `web/`);
`/app/node_modules` is pnpm's symlinked store (worker, plus `prisma`/`tsx` at
boot). They are deliberately not merged — the layouts differ and merging them
fails subtly.

The hazard is that **Node resolves upward**: a package missing from
`web/node_modules` resolves from `/app/node_modules` instead, silently. That
used to hide gaps in the standalone bundle entirely; now that the sibling tree
is pruned it only hides those whose package the *worker* also happens to need,
which is a much smaller set but not empty. `scripts/smoke-image.sh` probes `/`
for a real *dynamic render*, not just `/api/health`, because health never
exercises the React render path (and the not-found page is a prerender served
from disk, so it proves nothing about rendering either).

`/app/node_modules` is **pruned at build time** to the closure reachable from
`worker/index.ts` and `prisma/seed.ts` (`scripts/prune-worker-tree.mjs`), so it
holds ~272 of the ~553 production packages. Roots are derived from the same
import walk `lint:worker-graph` uses (`scripts/worker-graph.mjs`) — a hand-kept
list would drift from the graph, and the guard would then be checking something
other than what gets cut.

**Adding a worker dependency means it must be a production dependency.** The
guard rejects a devDependency reached from the worker graph, because such an
import resolves on your machine and in every test and is simply absent at
runtime. `prisma/seed.ts` counts as worker-reachable: web boot runs it against
this same tree.

The prune carries its own sanity checks, and they are the point rather than
decoration — this is the one step in the build that can produce a green image
and a dead container. Named sentinels are stat-ed against the *post-prune* tree,
plus a deliberately slack 25% survivor floor for the catastrophic case.
`typescript` is deliberately *not* a sentinel: Prisma loads `prisma.config.ts`
through `c12` → `jiti`, and `typescript` is only an optional peer of `prisma`,
which `pnpm prune --prod` drops since pnpm 12.7. A sentinel on it once failed
every image build (#538) while guarding nothing.

The image ships no pnpm, and no npm either: the runtime stage is plain
`alpine` with only the `node` binary copied from the `base` stage's digest, so
the Alpine release line is written in three places that must move together
(listed at the Dockerfile's runtime-stage line tripwire, which checks the two
image tags against each other). Both roles invoke tooling by explicit path
(`node_modules/.bin/tsx`, `node_modules/.bin/prisma`); web runs
`node web/server.js`, not `next start`.

A package that's already in the base image, directly or through its apk origin
(e.g. busybox → busybox-binsh/ssl_client), is pinned only to pull a repository
fix in before a new base image of that release line ships it. CI's "Flag apk
pins the base image already satisfies" step (in `build-image`) warns once the
base has caught up; then drop the pin (and its Dockerfile comment) in the PR
that bumps the base. On `main`, the `apk-pin-issue` job keeps an issue labelled
`apk-pin-satisfied` open while any pin is satisfied, and closes it once none
are.

**Both roles serve `/api/health` on port 3000.** The worker runs a small
`node:http` server (`worker/health-server.ts`) at the same path as web, started
*before* pg-boss so a worker wedged connecting to Postgres reports unhealthy
rather than being unprobeable. Same port is safe because containers have
separate network namespaces — that is what lets one `HEALTHCHECK` line in the
shared Dockerfile cover both services. Locally the two collide, so
`WORKER_HEALTH_PORT` overrides it for dev only. Health = dependencies ok **and**
the queue heartbeat fresh (`worker/heartbeat.ts`, 30s beat / 120s stale), so a
hung-but-alive worker goes unhealthy too. Note Docker only probes *running*
containers: a crash-loop never reports `unhealthy`, it stays `starting`, so
alerting must treat anything but `healthy` as down.

**Search and embeddings are eventually consistent by design.** `enqueueSearchIndex` and
`enqueueEmbed` swallow their errors and log a warning — a failed enqueue must never fail
the user's mutation. Recovery is the nightly `search.reindex` (rebuilds the single `house`
Meili index in place) and `embed.backfill` (every boot, nightly, plus the admin Rebuild
button). The backfill is the embedding pipeline's actual guarantee: it deletes chunks
whose source is gone, archived or opted out; enqueues live rows with none; and re-enqueues
any whose stored `contentHash` no longer matches the canonical text (DB reads only —
Voyage is called just for the mismatches). `embeddings` is polymorphic with no FK, so **no
cascade ever reaches it** — delete actions enqueue tombstones as a courtesy, and retrieval
filters on the same liveness predicate (`lib/embedding/live-source.ts`) so a deleted source
never reaches the chat prompt in between. A new `EmbeddingEntityType` needs a rule there
(typecheck enforces it) and a rung in `buildCanonical`. `CHECKLIST_ITEM` is keyed by
`ChecklistItem.id`, never the checklist's. Embeddings are gated on `ASK_ENABLED` at both
producer and consumer (the orphan sweep is not — it calls no API). Voyage transport
failures and timeouts are `VoyageRetryableError`, rethrown so pg-boss retries with backoff;
`VoyageFatalError` is swallowed so it doesn't burn budget in a loop.

**Frontend.** Pages are server components — no `page.tsx` carries
`'use client'`. Every page composes one of the shells in `app/(app)/_components/`:
`PageHeader`, `ListPageShell`, `FormPageShell`, `DetailPageShell`, plus
`components/EmptyState.tsx`. There is no generic DataTable — tables are per-domain
wrappers over `components/ui/table.tsx`. UI primitives are shadcn (`style: base-nova`)
backed by **`@base-ui/react`, not Radix** — so use the `render` prop, not `asChild`:
`<Button render={<Link href="/items/new" />}>`. Add primitives with
`pnpm dlx shadcn@latest add <name>` rather than hand-writing them, and install transitive
component deps explicitly (the CLI doesn't reliably pull them).

Tailwind v4 with no config file: tokens live in `app/globals.css` (`:root` raw palette
using `light-dark()`, then `@theme` mapping them to Tailwind/shadcn names). The `dark:`
variant is redefined there to fire on `prefers-color-scheme` **or** `[data-theme="dark"]`
— don't revert it to Tailwind's default or the theme toggle breaks.

## Rules that bite

### TypeScript is one plain TS 7 entry

```jsonc
"typescript": "7.x.y"   // the Go port; owns bin `tsc`; no TS 6-compatible JS API
```

**"No TS 6-compatible API" is not "no API".** Since 7.1 the package exports a new
JavaScript API (`typescript/sync`, `typescript/async`, `typescript/ast`, …), but
`import ts from 'typescript'` yields only `version` and `versionMajorMinor`: no
`ts.createProgram`, and no `lib/typescript.js`. Code written for the TS 6 API needs
porting, not a new import path. Nothing first-party imports either API.

History: until Next 16.3 this was two aliased entries (a TS 7 compiler plus a TS 6
JS-API shim), because Next loaded `next.config.ts` through the TS 6 API. Issue #388
collapsed them. That history, the packages once believed to need the TS 6 API, and what
the new API offers are in
[`docs/README.md` § TypeScript toolchain](docs/README.md#typescript-toolchain) — read that
before changing anything here.

Two rules:

- **Don't set `experimental.useTypeScriptCli: false` while on TS 7.** Next then looks for
  the TS 6 API at `typescript/lib/typescript.js`, which TS 7 doesn't ship; the new API
  doesn't satisfy it. `next build` exits 1 (*"TypeScript 7.x.y does not provide the
  compiler API required by Next.js"*), and `next dev` logs the same error as an unhandled
  rejection after printing "Ready".
- **If something needs the TS 6 JS API, add the shim under its own alias**
  (`@typescript/typescript6`) rather than downgrading the `typescript` entry.

### `.env` is loaded per entry point, never globally

Nothing loads `.env` for the whole process tree. Every entry point does it itself:
Next.js natively, `tsx --env-file=.env` for the e2e harness, `--env-file-if-exists` for
`db:seed`, `dotenvFallbacks()` in `vitest.env.ts` for Vitest, and `process.loadEnvFile()`
at the top of `prisma.config.ts` for the Prisma CLI. **A new entry point must wire itself
up** — nothing does it for you, and the symptom is never "`.env` wasn't loaded".

Prisma 7 is the sharp one. It stopped loading `.env` automatically, and `env('DATABASE_URL')`
resolves at config *load* time, so without that line every `db:*` command dies with
`PrismaConfigEnvError: Cannot resolve environment variable: DATABASE_URL`.

That regression arrived with the Prisma 6 -> 7 upgrade (`28066ac`, 2026-05-04) — 6 loaded
`.env` for you — and then hid behind two independent masks:

1. The generated client persisted in `node_modules`, so nothing re-ran the CLI.
2. CI sets `DATABASE_URL` as a **job-level env** in every job that runs the Prisma CLI, so
   CI cannot reproduce it.

Use `process.loadEnvFile()`, not `dotenv`: `engines.node` is pinned well past the 20.12
that added it, so the builtin needs no feature check, and it does **not** overwrite
already-set variables — which is what keeps CI's job env and a one-off
`DATABASE_URL=… pnpm db:migrate` winning over `.env`.

### Calendar dates are not instants

This is the repo's most expensive recurring bug class — fifteen bugs, eight fixes. The
rule is written out at the top of `lib/time/tz.ts`:

- **Instants** (`now`, `completedAt`, `receivedAt`, `archivedAt`) must be interpreted
  *through* the house timezone to find their day: `startOfDayUtc(instant, tz)`.
- **Calendar dates** (`nextDueOn`, `startsOn`, `endsOn`, `performedOn`, `purchaseDate`,
  `installDate`, `contractEndsOn` — every `@db.Date` column) are *already* a day. Read
  them in UTC. **Never run one through a timezone.**

`tzParts(nextDueOn, tz)` reads `2026-07-15T00:00:00Z` as "Jul 14" in Chicago and every
due date slides back a day. In the other direction, `performedOn: new Date()` at 8pm
Chicago stores *tomorrow* — a `date` column silently truncates a bad write to its UTC
day rather than rejecting it.

Two defenses exist, and both need maintaining when you add a `@db.Date` column:

1. The branded `CalendarDate` type, applied once at the DB boundary by the types-only
   `CalendarDateColumns` map in `lib/db-client.ts`. Add new date columns to that map.
2. The runtime write guard in `lib/calendar-date-guard.ts`, which recurses into nested
   relation writes (`reminder.create({ data: { targets: { create: [{ nextDueOn }] } } })`
   is exactly how targets are made). Add new columns to `CALENDAR_DATE_FIELDS`;
   `lib/calendar-date-guard.test.ts` fails until the map matches the schema's
   `@db.Date` columns.

Both key off `@db.Date`, so **a column that holds a day must be `@db.Date`**. A day kept
in a plain `DateTime` escapes both: `IncomingEmail.aiExtractedPerformedOn` did, and the
inbox showed every extracted service date a day early in US browsers.

`getHouseTimezone()` (`lib/house-profile/queries.ts`) reads the singleton
`HouseProfile.timezone` and answers exactly one question: *what day is it now*. For
display, `formatCalendarDate` (forces UTC) and `formatHouseDay` (instant → house day)
are **not** interchangeable. All wall-clock/offset/ISO-week math belongs in
`lib/time/tz.ts` — don't re-roll `Intl` parsing elsewhere.

Related: rrule numbers weekdays Mon=0..Sun=6 while JS uses Sun=0..Sat=6. Use the
`RRULE_WEEKDAY` map in `lib/reminders/recurrence.ts`; never pass a raw JS weekday to
`byweekday`.

### Every page gates itself; a layout is not an auth boundary

**The first statement of every page default export and every `generateMetadata` under
`app/(app)/` is `await requireUser()` (or `requireAdmin()` under `admin/`), from
`lib/auth-guard.ts`.** The `(app)` and `admin` layouts redirect too, but that is UX only:
Next renders a route's layout and page segments in parallel, so a page with no gate of
its own runs its queries and serializes them into the response while the layout is busy
redirecting. A cookieless `GET /items` received every item name that way, and a MEMBER
received `/admin/ai`, for as long as the layout was the only gate.
`tests/unit/app-auth-gate.test.ts` fails on a page whose first statement is not the gate,
and `tests/e2e/auth-gate.spec.ts` (`@critical`) asserts on response bodies, not on the
status: a 307 is exactly what the leaky version returned too. Both helpers are
`cache()`d, so the layout, metadata and page share one session read per request.

`middleware.ts` was removed due to an Auth.js v5 JWE-vs-database-session incompatibility,
so nothing gates by URL either: **a page created outside the group (e.g. `app/items/`)
ships publicly.** The unit test also pins the set of pages outside `(app)` (today only
`app/page.tsx`, which just redirects). Route handlers in `app/api/` carry their own inline
gate; the token-scoped `calendar/[token]` and `inbound-email/[token]` routes are
deliberately public.

### Inbound email is hostile input; the file route is the XSS boundary

The webhook's token + HMAC authenticate **ForwardEmail**, not the sender. Whoever
knows the inbox address controls the body, every attachment's bytes, filename and
declared `Content-Type`, and can forge `From:`.

- **`/api/files/[id]` decides what renders** (`lib/attachments/serve.ts`): a
  raster/PDF allow-list inline, everything else an `application/octet-stream`
  download, always `nosniff` + a `sandbox` CSP. It reads the stored type at
  *serve* time, which is what covers rows ingested before types were sniffed.
  The one exception: a PDF whose bytes start with `%PDF-` (checked at serve
  time, not trusted from the row) drops `sandbox`, because it blanks in-page
  PDF viewers (Orion, Safari ≤ 18.3). Never serve a stored file any other way.
- **Ingest trusts neither the declared type nor the name**
  (`lib/incoming-email/normalize-attachment.ts`): magic-byte sniff to an
  allow-listed type or octet-stream; on-disk name always `original.<ext>`.
- **Auto-stub needs a DMARC pass AND a sender bound to the vendor**
  (`lib/incoming-email/auth-results.ts`). DMARC is read fail-closed from
  mailauth's `dmarc.status.result` in `authResultsJson`, and only counts when
  mailauth's evaluated `dmarc.domain` is the stored From address's domain. It
  proves the From *domain*, not that it is the vendor's, so `senderBoundToVendor`
  also requires the From address to be the vendor's stored `email`, or on its
  exact domain when that domain isn't shared (mailbox providers, ISPs, their
  regional variants). Billing-platform senders (Intuit, Square, …) never bind,
  even exactly: every merchant sends from the same address. Both gate
  *both* the AI and the heuristic path. Every other input, the AI's `vendorId`
  included, is a model output the email can steer, and the heuristic vendor
  match is deliberately loose (notes, display name, subject): those may pre-fill
  triage, never auto-stub. A vendor with no DMARC record or no stored email
  never auto-stubs, by design.
- **A `next.config.ts` `headers()` entry beats a route handler's header of the
  same name.** Next writes config headers first and drops the handler's
  (`send-response.js`), which is why the global CSP skips `/api/files/`. No
  script-src CSP: it needs nonces from a `proxy.ts`, and a proxy truncates
  bodies over 10 MB, which breaks inbound HMAC.

### A log level is a reporting decision

`logger.error(...)` / `logger.fatal(...)` with an Error (`{ err }`, or the Error as the
first argument) **is a Sentry event** when `SENTRY_DSN` is set, via the bridge in
`lib/observability/error-reporter.ts`. `warn` never is. So: expected or retried failures
log at `warn`; failures someone should look at log at `error` with the `err`. An error
line without an Error is not reported, and an Error the call site already passed to
`Sentry.captureException` is not reported twice. Details: `docs/observability.md`.

### Migrations carry SQL that Prisma cannot regenerate

`prisma migrate diff` will not reproduce any of this — re-append it by hand if you ever
squash migrations, and eyeball every generated migration for DROPs of:

- **XOR `CHECK` constraints** on the multi-target join tables (`service_record_targets`,
  `warranty_targets`, `incoming_email_targets`) and on vendor links / attachment storage.
- **`NULLS NOT DISTINCT` unique indexes** on `(parentId, itemId, systemId)`. Prisma emits
  a plain `@@unique`, which under default Postgres semantics would *not* dedupe rows
  where one target column is NULL.
- **The IVFFlat pgvector index** on `embeddings`.

One deliberate exception: `reminder_targets` relaxed its XOR to "at most one" so an
unlinked chore can own a both-NULL standalone row carrying its cadence. That "only CHOREs
may do this" rule is enforced in `lib/reminders/actions.ts`, not by the database.

The dev DB is disposable — if a migration blocks, reset and reseed rather than doing
checksum surgery.

### Chores and reminders share a table

One `ReminderKind` discriminator, same recurrence, same targets. Chores are **never**
notified (`reminders-tick` filters `kind: 'REMINDER'`), may have zero targets, and honor
`autoComplete`; reminders require ≥1 target and have `autoComplete` coerced to `false`
server-side. Digests intentionally *do* include chores — that asymmetry is by design,
don't "fix" it with a kind filter.

### `pnpm lint` is four tools, and three of them surprise people

- **`lint:tokens`** (`scripts/lint-css-tokens.mjs`) asserts every `var(--token)` reference
  has a matching definition somewhere in the tree. A typo'd token resolves empty and
  silently drops the whole CSS declaration, which is why this exists. Tokens owned by
  upstream stylesheets must go in the `EXTERNAL_TOKENS` allow-list.
- **`lint:knip`** flags unused files, exports, and deps across the full import graph. It
  runs on **pre-push**, not pre-commit, because mid-branch exports are legitimately
  transient. It most often trips on a speculatively-exported schema or a new
  entry-shaped file missing from the `entry` array in `knip.json`. `components/ui/**` is
  ignored, so unused shadcn primitives are fine. It runs through
  `scripts/lint-knip.mjs`, which exists because knip treats a **config-load failure as
  non-fatal** — it prints `ERROR: …` and exits 0, so `pnpm lint` stayed green while a
  plugin was silently switched off. The wrapper passes knip's own exit code through and
  fails on those `ERROR:` lines. Don't call `knip` directly in a script.

Never `--no-verify`. If a hook blocks, fix the hook or the issue. Note that `git commit`
can fail *silently* behind the Biome pre-commit hook — verify HEAD actually moved.

### Playwright gotcha

Click the `label[for="…"]`, not the bare `RadioGroupItem` — the underlying control is
visually collapsed and Playwright errors with "outside of viewport". See the target
pickers in `tests/e2e/systems.spec.ts`.

Visual-regression baselines are platform-pinned to the linux Playwright image and must
only be regenerated through `pnpm test:visual:update` (the dockerized harness). Baselines
generated on macOS will diff on every subsequent run.

**After any `@playwright/test` bump, run `pnpm exec playwright install`.** The version
has to agree in three independent places, and only CI fixes itself:

| Where | Kept in sync by |
|---|---|
| CI | the workflow runs `playwright install` every job |
| `tests/e2e/visual.Dockerfile` | Renovate — grouped with the npm client under `groupName: playwright` (#324) so the image and the client can only move together |
| **your machine's `~/Library/Caches/ms-playwright`** | **nothing — do it by hand** |

All three fail the same unhelpful way, pointing at a missing binary rather than at a
version mismatch:

```
Error: browserType.launch: Executable doesn't exist at
  …/chromium_headless_shell-1234/chrome-headless-shell
```

If that appears right after a dependency update, it is a stale browser cache, not a
broken test. It bit both the dockerized harness (#325) and the host in the same session.

### Releases retag a digest; they never rebuild

Main pushes publish `main` + `sha-<full>` only. `latest`, `X.Y.Z`, `X.Y` and `X` are
written solely by `release.yml` on a published `vX.Y.Z` GitHub Release, which retags
the tagged commit's existing `sha-<full>` digest (forward-only for the floating
tags; operator view in [`docs/README.md` § Image tags and releases](docs/README.md#image-tags-and-releases)).
Two things follow:

- **`ci-pass` must keep `publish-manifest` in its `needs`.** release.yml reads a
  green `ci-pass` as "this commit's image is published"; without that edge a failed
  publish would let the walk-back silently ship the parent's image.
- **Nothing inside the image may claim a release version.** The image is built before
  anyone decides it is `1.4.0`, so the footer, `/api/health` and the Sentry `release`
  report the commit SHA (`lib/git-sha.ts`). Don't reintroduce `package.json`'s
  `version` there, and don't bake a semver in at build time: that means rebuilding on
  release, which defeats "the release is the image that passed CI".

## Conventions

- **Dependency pinning:** every dep is pinned to an exact version (`x.y.z`, no range
  prefix) — as are `engines` and `packageManager`. `pnpm-workspace.yaml` enforces
  `savePrefix: ""`, and the shared Renovate preset (`github>owine/renovate-config`) uses
  `rangeStrategy: "pin"`. Renovate drives updates; don't hand-edit versions or
  reintroduce `~`/`^`. Verify a dep is on its current major and actively maintained
  before adding it.
- **pnpm settings live in `pnpm-workspace.yaml`, not `.npmrc`.** pnpm 11 reads only
  registry, authentication and certificate settings from INI files; every other key
  there is silently ignored — no warning, no error. This repo had four inert keys in a
  root `.npmrc` for exactly that reason; the file is gone. Add settings in
  `pnpm-workspace.yaml` (camelCase) and confirm with `pnpm config get <key>` — a
  setting that answers `undefined` is not in effect.
- **Release-age soak belongs to Renovate.** The shared preset gates every update on age
  (3 days minor/patch, 7 days majors, 0 for CVEs and lockfile maintenance). Do not add
  `minimumReleaseAge` here. A pnpm-side soak double-gates against Renovate: Renovate's
  gate decides when a PR opens, pnpm's decides when a lockfile can be written, so a
  release in the gap gets bumped in `package.json` and then refused by the resolver —
  `renovate/artifacts` fails, the lockfile goes stale, and `--frozen-lockfile` rejects
  the PR. The 0-day CVE tier fails hardest. `pnpm-workspace.yaml` carries the full
  rationale. `preferFrozenLockfile: true` makes a stale `pnpm-lock.yaml` fail CI rather
  than silently self-repair, which is why a long-lived branch should be rebased before
  merge.
- **Env:** `lib/env.ts` exports a lazy Zod-validated `getEnv()`. Lazy is deliberate —
  eager validation breaks tests at import time.
- **Logging:** secrets are scrubbed centrally in `lib/logger.ts` + `lib/log-scrub.ts`
  (known keys redacted, values pattern-scrubbed). Don't re-roll per-site redaction.
- **Commits:** SSH-signed via 1Password (`commit.gpgsign=true`).

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This section is hand-maintained; `next dev` does not touch this file. Next 16.4 writes the
same block to `AGENTS.md` when it detects a coding agent, which `agentRules: false` in
`next.config.ts` turns off (see `node_modules/next/dist/server/lib/generate-agent-files.js`).

`AGENTS.md` holds **independent** managed blocks, each with its own switch. The docs-rules
block above is off. The **upgrade-reminder** block (`experimental.agentUpgrade`, Next 16.5,
default `'security'`) is deliberately **on and committed**. It fires only when the installed
Next has a security advisory with a fix ready: an agent-run `next dev`/`next build` then stops
once with instructions to report the upgrade. Report it to the user, and don't upgrade by hand:
Renovate owns version bumps (tick the Dependency Dashboard entry to pull it in sooner).
`next dev` keeps the committed block in sync. If `AGENTS.md` shows up modified or with a new
block after a Next bump, that is Next adding or changing a managed block: read
`generate-agent-files.js` and decide on purpose whether to keep it.

@AGENTS.md
