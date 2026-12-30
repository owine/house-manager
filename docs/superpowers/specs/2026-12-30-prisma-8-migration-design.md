# Prisma 7 to 8 migration

**Date:** 2026-12-30
**Status:** Rejected 2026-12-30 in favour of ZenStack v3 (`2026-12-30-orm-evaluation.md`). Kept for its findings about Prisma 8
**Trigger:** #926 (Renovate, `prisma` 7.10.1 to 8.0.1, CLI only)

## Summary

Prisma 8 is a different ORM under the same name. There is no `@prisma/client` 8, no `PrismaClient`, no `$extends`, no `migrate deploy`, and every query is rewritten.

## Scope

| Area | Size |
|---|---|
| Production query calls | 385 in 61 files |
| Test query calls (mostly fixtures) | about 1,865 in 90 files |
| Production raw SQL | 14 sites in 7 files |
| Interactive transactions | 21 |
| Relation filters (`some` / `none`) | 7 files |
| Code using the `CalendarDate` type | 44 files |
| Files importing from `@prisma/client` | 40 |
| Migrations | 18, with 9 CHECKs, 5 `NULLS NOT DISTINCT` indexes and 1 ivfflat index written by hand |

Tests are about 83% of the calls. They stay on the v7 client until phase 5, which also gives us an independent reader of what v8 writes.

## What the spike showed

Run on 2026-12-30 in a throwaway clone and a pgvector:pg19 container, with `prisma` and `@prisma/orm-*` at 8.0.1, TypeScript 7.1.2 and Node 26.15.1.

### Works

- v7 and v8 run side by side on one database. `prisma7 migrate deploy` still works after `db sign`.
- TypeScript 7 typechecks the generated contract (380 KB) with the whole repo in under 2 seconds.
- `tsx` and a `next build` standalone server both ran v8 queries.
- Nested relation filters, includes with counts, `ilike`, upsert, skip-duplicates, advisory locks, `forUpdate`, compare-and-swap counts, pgvector insert and nearest-neighbour search.
- A replacement Auth.js adapter (appendix A). `@auth/prisma-adapter` needs the v7 client, and Prisma has no v8 guide for Auth.js.

### Hazards

| # | Hazard | Evidence | Handling |
|---|---|---|---|
| H1 | `prisma db update` drops all 9 CHECKs and the vector index while the contract is read from `schema.prisma` | Dry run planned 10 drops | Never run or script `db update` before phase 4. The native contract in phase 4 plans 0 operations |
| H2 | A fresh database built from the generated baseline has 0 CHECKs, 0 `NULLS NOT DISTINCT` indexes and no ivfflat index | Catalog query | Native contract plus a patched baseline (appendix C) |
| H3 | v8 cannot express `NULLS NOT DISTINCT` or the vector operator class, and `db verify --strict` does not notice either one | Strict verify passed on a database with `vector_l2_ops`, which cosine queries cannot use | Catalog tests (phase 0) and a `pg_dump` diff (phase 4). Do not rely on `verify` |
| H4 | `@default(cuid())` becomes cuid2, whose ids are random. Chat ordering relies on ascending ids | 6 sequential inserts were not in order | `position` column (phase 1) |
| H5 | `update` and `delete` on a missing row return `null` instead of throwing P2025. 77 production sites | `updateFirst` and `deleteFirst` returned `null` | Each slice decides per call: check for `null`, or keep it as a no-op on purpose |
| H6 | `@db.Date` reads as a `YYYY-MM-DD` string | Row shape | `CalendarDate` becomes a branded string first, on v7 (phase 1) |
| H7 | A date column still truncates an instant silently, and a raw `Date` is stored as a day that depends on the process timezone | The same write stored 07-15 in Chicago and 07-16 in UTC | Middleware guard (appendix B). It keys off the column codec, so `CALENDAR_DATE_FIELDS` and the recursive walk go away |
| H8 | Decimal columns accept only `BigNumber`; strings and numbers throw | `RUNTIME.ENCODE_FAILED` | Convert at each write. `toNumber()` and `toFixed()` still work on reads |
| H9 | `whereUnique` accepts only the primary key here, because v7 built `@unique` as an index and not a constraint | Type error and `ORM.ARGUMENT_INVALID` | Use `.where({ ... }).first()` for email, slug and token lookups |
| H10 | `verification_tokens` has no primary key, so `deleteFirst` is refused | `ORM.ROW_IDENTITY_MISSING` | `deleteAll` (appendix A) |
| H11 | A transaction cannot span the two clients | By design | Slices follow transaction boundaries |
| H12 | `db migrate` fails on a v7 database that was never signed. This includes a restored old backup | `type "ChatProposalKind" already exists` | Boot step that signs first (phase 4) |
| H13 | v8 transactions have no default timeout; v7 uses 5 seconds | v8 docs | Set `transactionOptions.timeout` to 5000 |
| H14 | List columns read as `(string \| null)[] \| null` | Printed contract: `String?[]?` | Normalise in queries, then tighten the 5 columns after phase 4 |

`undefined` in a filter now throws instead of matching everything. That is safer, but conditional filters must be written with `.with()`.

### Prisma package footprint

Unpacked size of the dependency closure on macOS, without TypeScript. Indicative only; the image has to be measured in phase 2.

| Set | Packages | Size |
|---|---|---|
| Today (v7) | 163 | 342 MB |
| Both versions installed | 386 | 726 MB |
| v8 runtime and CLI | 310 | 443 MB |
| v8 runtime only | 98 | 68 MB |

The middle state is large because `@prisma/client` 7 accepts any `prisma` as its peer and so pulls in the v8 CLI. Phase 2 has to deal with that before anything ships.

## Approaches considered

| Approach | For | Against |
|---|---|---|
| **A. Prepare on v7, then slice by slice (recommended)** | Every PR ships and can be reverted. Type changes are separate from the ORM swap | Two clients and a larger image for a while |
| B. One pass | No coexistence period | 385 production calls, auth, dates and migrations in one unreviewable PR |
| C. Stay on 7 until 2028 | No work now | Same work later. Valid as a pause, which is what the gate is |
| D. Move to another ORM | The query rewrite is being paid for anyway | Evaluated on 2026-12-30, see `2026-12-30-orm-evaluation.md`. ZenStack v3 needs no query rewrite |

## Phases

### Phase 0: hold and guard (v7)

Renovate hold, `extensions = [vector]` (v8 refuses `pgvector(map: "vector")`; v7 sees no drift), and catalog tests for every hand-written constraint. Three CHECKs, one index and the operator class had no test.

### Phase 1: decouple (v7)

- **1a.** SQLSTATE-based `isUniqueViolation`, replacing `instanceof` checks.
- **1b.** `position` on chat messages and proposals.
- **1c.** `CalendarDate` becomes a branded `YYYY-MM-DD` string. The v7 result extension converts on read. v7 rejects bare day strings in both `data` and `where`, so writes and filters go through an explicit `toDbDate()`, which each slice later deletes. This is the largest prep item and gets its own plan.
- **1d.** One module re-exporting the enum and model types that 40 files import from `@prisma/client`.

### Gate

Start phase 2 only when all of these hold:

- Phases 0 and 1 are released and have run in production.
- At least one 8.x minor has followed 8.0, and its notes contain no change to `prisma7Schema`, `db sign` or migration files that affects us.
- The recommendation in `2026-12-30-orm-evaluation.md` has been rejected.

### Phase 2: side by side, one pilot

Install v8, move v7 to `@prisma/prisma7` and `prisma7.config.ts`, and point every v7 command at `prisma7`: package scripts, compose command, smoke test, integration global setup, pg-dump restore test, CI drift check, Dockerfile COPY, prune roots and sentinels. Add `lib/db8.ts` with the guard, `timeout: 5000` and `verifyContractSignature: false` (v7 still owns the schema). CI runs `contract emit` and fails on a diff. Port `lib/house-profile` as the pilot.

**Exit:** image size and connection count measured and accepted.

### Phase 3: slices

One PR each, in this order. Integration tests keep using the v7 client for fixtures and assertions.

| # | Slice | Note |
|---|---|---|
| 1 | notes | Smallest full create, read, update, delete |
| 2 | search, ask, embedding, calendar, digests, dashboard | Mostly reads; raw SQL; pgvector |
| 3 | vendors and vendor links | RESTRICT foreign key errors |
| 4 | checklists | |
| 5 | items, warranties, attachments | Dates and decimals |
| 6 | parts | Hardest filters (`LIVE_PART`) |
| 7 | service records | |
| 8 | reminders, completion webhook, chore tick | Share `completeTargets(tx)`, so they move together |
| 9 | inbound email and its classify job | Share `create-service-record.ts`, so they move together |
| 10 | systems | Detach transactions |
| 11 | chat and AI | Advisory lock, proposals |
| 12 | remaining worker jobs, rename cascade, notifications, house pages | |
| 13 | auth | Alone, so it can be reverted alone |

### Phase 4: migration ownership

1. Build the native contract: `contract print` with the vector field temporarily removed, then add the vector field, the 9 CHECKs and the ivfflat index from `contract infer`. In the spike this passed strict verify and planned 0 operations.
2. Generate the baseline and patch it (appendix C).
3. Acceptance test: normalised `pg_dump --schema-only` of a v7-built and a v8-built database must match, apart from the equivalent `ARRAY[]::text[]` and `'{}'::text[]` defaults.
4. Boot step: if `_prisma_migrations` exists and there is no v8 signature, sign against the baseline before `db migrate`. This covers a skipped release and a restored backup. `db sign` takes a contract reference, but signing against an older baseline has **not** been tested.
5. Rewrite the CI `migrate-check` job and `docs/backups.md`.

Take and verify a backup before the release that contains this phase.

### Phase 5: remove v7

Port the seed, e2e helpers and about 1,865 test calls (a codemod for the simple shapes is worth trying), then remove `@prisma/client`, `@prisma/adapter-pg`, `@prisma/prisma7` and `@auth/prisma-adapter`. Update the Prisma sections of `CLAUDE.md`.

## Rollback

| Phase | How |
|---|---|
| 0 to 3 | Revert the PR. The schema is still owned by v7, and both clients read the same rows |
| 4 | Redeploy the previous release. v8 only adds a `prisma` schema for its own records and leaves `_prisma_migrations` in place. After the first v8-only schema change, roll back from a backup |
| 5 | Revert, while no v8-only schema change has shipped |

## Not covered by the spike

Performance against v7, Sentry tracing of v8 queries, connection pool sizing with two clients, the built Docker image, and signing against an older baseline.

## Appendices: spike code

Appendices A and B ran against a real database in the spike.

### A. Auth.js adapter

```ts
import type { Adapter, AdapterAccount, AdapterUser } from 'next-auth/adapters';
import { db8 as db } from './db8';

const { User, Account, Session, VerificationToken } = db.orm.public;

/** Auth.js hands over keys that are present but undefined; the DB default must win. */
function defined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

export function prisma8Adapter(): Adapter {
  return {
    createUser: ({ id: _id, ...data }: AdapterUser) => User.create(defined(data)),
    getUser: (id) => User.whereUnique({ id }).first(),
    getUserByEmail: (email) => User.where({ email }).first(),
    async getUserByAccount({ provider, providerAccountId }) {
      const account = await Account.where({ provider, providerAccountId }).include('user').first();
      return account?.user ?? null;
    },
    async updateUser({ id, ...data }) {
      const user = await User.where({ id }).updateFirst(defined(data));
      if (!user) throw new Error(`updateUser: no user ${id}`);
      return user;
    },
    async deleteUser(id) {
      await User.where({ id }).deleteFirst();
    },
    async linkAccount(data: AdapterAccount) {
      const { id: _id, ...account } = data as AdapterAccount & { id?: string };
      await Account.create(defined(account) as Parameters<typeof Account.create>[0]);
    },
    async unlinkAccount({ provider, providerAccountId }) {
      await Account.where({ provider, providerAccountId }).deleteFirst();
    },
    createSession: (data) => Session.create(data),
    async getSessionAndUser(sessionToken) {
      const row = await Session.where({ sessionToken }).include('user').first();
      if (!row) return null;
      const { user, ...session } = row;
      return { user, session };
    },
    updateSession: ({ sessionToken, ...data }) => Session.where({ sessionToken }).updateFirst(defined(data)),
    async deleteSession(sessionToken) {
      await Session.where({ sessionToken }).deleteFirst();
    },
    createVerificationToken: (data) => VerificationToken.create(data),
    // verification_tokens has no primary key, so deleteFirst() is refused (ORM.ROW_IDENTITY_MISSING).
    async useVerificationToken({ identifier, token }) {
      const [row] = await VerificationToken.where({ identifier, token }).deleteAll();
      return row ?? null;
    },
  };
}
```

### B. Calendar date guard

It blocked instants in top-level, nested, bulk, transactional and `where` positions, and allowed days and `null`.

```ts
/** v8 middleware: a date column accepts a day, never an instant. */
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const calendarDateGuard = {
  name: 'calendar-date-guard',
  async beforeEncode(_plan: unknown, _ctx: unknown, params?: { entries(): Iterable<{ value: unknown; codecId?: string | undefined }> }) {
    for (const { value, codecId } of params?.entries() ?? []) {
      if (codecId !== 'pg/date-string@1' || value == null) continue;
      if (typeof value !== 'string' || !DAY.test(value)) throw new Error(`calendar date column got ${value instanceof Date ? value.toISOString() : String(value)}; pass a YYYY-MM-DD day`);
    }
  },
};
```

### C. Baseline patch

Add `rawSql` to the import from `@prisma/orm-postgres/migration`, spread `...nullsNotDistinct` at the end of `operations`, then recompile with `node migrations/app/<baseline>/migration.ts`. This part ran in the spike.

```ts
const NULLS_NOT_DISTINCT: ReadonlyArray<readonly [index: string, table: string, columns: string]> = [
  ['warranty_targets_warrantyId_itemId_systemId_key', 'warranty_targets', '"warrantyId", "itemId", "systemId"'],
  ['incoming_email_targets_incomingEmailId_itemId_systemId_key', 'incoming_email_targets', '"incomingEmailId", "itemId", "systemId"'],
  ['part_links_partId_itemId_systemId_key', 'part_links', '"partId", "itemId", "systemId"'],
  ['reminder_targets_reminder_item_system_part_key', 'reminder_targets', '"reminderId", "itemId", "systemId", "partId"'],
  ['sr_targets_record_item_system_part_key', 'service_record_targets', '"serviceRecordId", "itemId", "systemId", "partId"'],
];
const isNnd = (index: string) =>
  `SELECT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('public."${index}"') AND indnullsnotdistinct)`;
const nullsNotDistinct = NULLS_NOT_DISTINCT.map(([index, table, columns]) =>
  rawSql({
    id: `nulls-not-distinct.${index}`,
    label: `Recreate "${index}" NULLS NOT DISTINCT`,
    operationClass: 'additive',
    target: { id: 'postgres' },
    precheck: [],
    execute: [
      { description: 'drop the plain unique index', sql: `DROP INDEX public."${index}"` },
      { description: 'recreate it', sql: `CREATE UNIQUE INDEX "${index}" ON public."${table}" (${columns}) NULLS NOT DISTINCT` },
    ],
    postcheck: [{ description: 'index is NULLS NOT DISTINCT', sql: isNnd(index) }],
  }),
);
```

The vector index needs the same treatment. This operation has **not** been run yet:

```ts
rawSql({
  id: 'embeddings.cosine-opclass',
  label: 'Recreate the embeddings index with vector_cosine_ops',
  operationClass: 'additive',
  target: { id: 'postgres' },
  precheck: [],
  execute: [
    { description: 'drop the default-opclass index', sql: 'DROP INDEX public."embeddings_embedding_cosine_idx"' },
    {
      description: 'recreate it for cosine distance',
      sql: 'CREATE INDEX "embeddings_embedding_cosine_idx" ON public."embeddings" USING ivfflat ("embedding" vector_cosine_ops) WITH (lists = 100)',
    },
  ],
  postcheck: [
    {
      description: 'index uses vector_cosine_ops',
      sql: `SELECT EXISTS (SELECT 1 FROM pg_index i JOIN pg_opclass o ON o.oid = i.indclass[0] WHERE i.indexrelid = to_regclass('public.embeddings_embedding_cosine_idx') AND o.opcname = 'vector_cosine_ops')`,
    },
  ],
})
```
