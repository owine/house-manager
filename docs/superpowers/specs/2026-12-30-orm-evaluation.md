# ORM evaluation: Prisma 8 vs ZenStack v3, Drizzle and Kysely

**Date:** 2026-12-30
**Status:** Approved 2026-12-30: ZenStack v3 is the target. The swap followed the same day; `lib/db-client.ts` is the real client module, and differs from the appendix.
**Follows:** `2026-12-30-prisma-8-migration-design.md`

## Recommendation

Make **ZenStack v3** the target instead of Prisma 8. If it falls through, fall back to **Drizzle**, once its 1.0 is final. There is no deadline: Prisma 7 gets fixes until about June 2028.

ZenStack keeps our schema file, our migrations and the query API. With one small client module and edits to 13 files, the existing test suite passed. The other three need all 385 production queries and about 1,865 test queries rewritten.

## Results

Each candidate ran in its own clone against a pgvector:pg19 database built from our migrations.

| | Prisma 8.0.1 | ZenStack 3.10.5 | Drizzle 1.0.0-rc.6 | Kysely 0.29.10 |
|---|---|---|---|---|
| Queries to rewrite | All | **None found** | All | All |
| Our integration tests | Not runnable without the rewrite | **724 of 724** (see note) | Not runnable without the rewrite | Not runnable without the rewrite |
| Schema source | Reads `schema.prisma` | **`schema.prisma` unchanged** | Generated from the database | Types generated from the database |
| Hand-written constraints on a rebuild | Loses all until ported; never sees `NULLS NOT DISTINCT` or the opclass | **Kept: same migration files** | Keeps CHECKs and opclass; loses the 5 `NULLS NOT DISTINCT` rules (expressible by hand as unique constraints) | Kept, if we run the SQL ourselves |
| `date` columns | String | `Date`, as today | String | Local-midnight `Date` until configured |
| `timestamp` columns | Correct | Correct in UTC and Chicago | Correct | **6 hours off** until type parsers are configured |
| Generated ids | cuid2, random (breaks chat order) | cuid, ascending, as today | Ours to supply | Ours to supply |
| Update of a missing row | Returns `null` | Throws, as today | Empty result | Empty result |
| Auth.js | Own adapter | Existing Prisma adapter works | Official adapter, not tried | Official adapter, but it wants Kysely 0.28 |
| Runtime size (unpacked) | 68 MB | 27 MB | 52 MB | 4 MB |
| Heaviest list query, p50 | Not measured | 21 ms | 4 ms | 7 ms |
| Known advisories (OSV) | 0 | 0 | 0 | 0 |
| Maturity | 8 days since first stable | Stable 3.x, small team | 1.0 is a release candidate; stable 0.45 lacks the relation filters we need | Pre-1.0 numbering, long established |

Prisma 7 today: 331 MB and 6.5 ms on the same measures. Sizes are macOS and exclude TypeScript.

**Note on 724 of 724.** The last full run was 723 of 724. The failure was a latent bug of ours: `lib/embedding/index.ts` reads a part's links with no `orderBy`. After adding one, that file passed on its own. (The prep work found the same bug in the service record and warranty reads.) Unit tests (1,811) also passed, before the final change to the client module.

## ZenStack in detail

### What had to change

- `lib/db.ts` and the test helper build a `ZenStackClient` (appendix).
- `Prisma.DbNull`, `Prisma.Decimal` and `Prisma.sql` / `join` / `empty` come from `@zenstackhq/orm`, `decimal.js` and Kysely's `sql`.
- Unique and foreign key checks read `dbErrorCode`.
- The calendar date write guard became a plugin, with its recursion unchanged.

A production build served 12 signed-in pages, and signed-out requests were still redirected.

### What is left

- **52 type errors** (from 179), almost all JSON, Decimal and input types still imported from `@prisma/client`. The generated ZenStack types replace them.
- ZenStack refuses at runtime to redefine a real column in a result plugin, so the `CalendarDate` brand is applied through types only. We lose the read-time assertion, which is redundant on `date` columns.
- `useVerificationToken` throws for an unknown token instead of returning `null`. We only use OIDC, so nothing calls it.

### Risks

| Risk | Mitigation |
|---|---|
| **Small team.** About 3,000 GitHub stars against 48,000 for Prisma. One maintainer made a third of the commits to the main branch since October | The switch is small in both directions, and the schema stays valid Prisma. ZenStack is built on Kysely, so queries can move there one at a time |
| **Migrations.** Its CLI wraps Prisma Migrate and installs Prisma **6**, which is out of support | Do not use it for migrations. Keep the Prisma 7 CLI for now. Replaying our 18 migration files with plain `psql` gave an identical schema, 730 of 730 lines, so a small SQL runner can replace it before 2028 |
| **Slower queries**, about 3 times on the heaviest list | Fine at household scale. Measure the worker's bulk jobs |
| **It follows Prisma's old API**, which Prisma has left | We would depend on ZenStack for it, not Prisma |

## Why not the others

- **Prisma 8:** full rewrite plus the hazards in the design document. Its advantage is the size of its team.
- **Drizzle:** the best rewrite target. Fastest, wide adoption, and close enough to SQL to state our constraints. Its generated relations crashed on our schema until one was renamed (`items.notes` is both a column and a relation), and the new relation API is only in the release candidate.
- **Kysely:** smallest and clearest, but we would write every relation, id and `updatedAt` ourselves, and its default date handling is precisely the bug class this repo keeps fixing.

## Next steps

1. **Prep on Prisma 7**, as separate PRs: hold `prisma` below 8 in Renovate and close #926; test every hand-written constraint; detect unique violations by SQLSTATE, including ZenStack's `dbErrorCode`; order the lists that feed the embedding hash.
2. **Swap in one PR.** Two clients are not needed, because the call sites do not change. Clear the 52 type errors first by moving type imports behind one module.
3. **Gate on what was not tested:** the full e2e suite, the worker and Docker image, Sentry capture of `ORMError`, and connection pool behaviour.
4. **Later, before 2028:** replace the Prisma 7 CLI with a plain SQL migration runner.

Rollback for step 2 is a revert. The database does not change.

## Appendix: client module from the spike

```ts
import { type ClientContract, definePlugin, type TransactionClientContract, ZenStackClient } from '@zenstackhq/orm';
import { PostgresDialect } from '@zenstackhq/orm/dialects/postgres';
import { Pool } from 'pg';
import { assertCalendarDateWrite } from '../calendar-date-guard';
import { asCalendarDate, type CalendarDate } from '../time/tz';
import { schema } from './schema';

const brandNullable = (d: Date | null): CalendarDate | null => (d ? asCalendarDate(d) : null);

const calendarDates = definePlugin(schema, {
  id: 'calendar-dates',
  onQuery: async ({ model, args, proceed }) => {
    const a = args as { data?: unknown; create?: unknown; update?: unknown } | undefined;
    for (const p of [a?.data, a?.create, a?.update]) if (p !== undefined) assertCalendarDateWrite(model, p);
    return proceed(args);
  },
});

// Types only. ZenStack refuses at runtime to redefine a real column, so this plugin
// is never installed; it only carries the CalendarDate brand into the client type.
const calendarDateBrand = definePlugin(schema, {
  id: 'calendar-date-brand',
        result: {
          reminderTarget: {
            nextDueOn: {
              needs: { nextDueOn: true },
              compute: ({ nextDueOn }) => asCalendarDate(nextDueOn),
            },
          },
          warranty: {
            startsOn: {
              needs: { startsOn: true },
              compute: ({ startsOn }) => asCalendarDate(startsOn),
            },
            endsOn: { needs: { endsOn: true }, compute: ({ endsOn }) => asCalendarDate(endsOn) },
          },
          serviceRecord: {
            performedOn: {
              needs: { performedOn: true },
              compute: ({ performedOn }) => asCalendarDate(performedOn),
            },
          },
          item: {
            purchaseDate: {
              needs: { purchaseDate: true },
              compute: ({ purchaseDate }) => brandNullable(purchaseDate),
            },
          },
          system: {
            installDate: {
              needs: { installDate: true },
              compute: ({ installDate }) => brandNullable(installDate),
            },
          },
          checklist: {
            nextDueOn: {
              needs: { nextDueOn: true },
              compute: ({ nextDueOn }) => brandNullable(nextDueOn),
            },
          },
          itemVendor: {
            contractEndsOn: {
              needs: { contractEndsOn: true },
              compute: ({ contractEndsOn }) => brandNullable(contractEndsOn),
            },
          },
          systemVendor: {
            contractEndsOn: {
              needs: { contractEndsOn: true },
              compute: ({ contractEndsOn }) => brandNullable(contractEndsOn),
            },
          },
          incomingEmail: {
            aiExtractedPerformedOn: {
              needs: { aiExtractedPerformedOn: true },
              compute: ({ aiExtractedPerformedOn }) => brandNullable(aiExtractedPerformedOn),
            },
          },
        },
});

const base = (connectionString: string | undefined) =>
  new ZenStackClient(schema, { dialect: new PostgresDialect({ pool: new Pool({ connectionString }) }) }).$use(calendarDates);
const branded = (c: ReturnType<typeof base>) => c.$use(calendarDateBrand);
export type Zen = ReturnType<typeof branded>;
export const createZen = (connectionString: string | undefined) => base(connectionString) as unknown as Zen;
export type ZenTx = Zen extends ClientContract<infer S, infer O, infer Q, infer M, infer R> ? TransactionClientContract<S, O, Q, M, R> : never;
```
