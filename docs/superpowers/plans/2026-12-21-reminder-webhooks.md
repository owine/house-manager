# Reminder Webhooks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let an automation (Home Assistant) complete a reminder or chore by POSTing to a per-reminder capability URL, `POST /api/reminders/hooks/<token>`.

**Architecture:** A new `ReminderWebhook` row per reminder stores `sha256(token)` plus the creating user. A public route hashes the path token, verifies the creator still owns the reminder, skips targets already completed on today's house day, and completes the rest through a `completeTargets()` helper extracted from the `completeReminder` server action so both share one transaction body. A client card on the reminder detail page enables, regenerates and revokes the token and shows the URL once.

**Tech Stack:** Next.js 16 route handler + server actions, Prisma 7 / Postgres, Zod, React (shadcn on `@base-ui/react`), Vitest (unit + Testcontainers integration), Playwright.

**Spec:** `docs/superpowers/specs/2026-12-21-reminder-webhooks-design.md`. Read it first.

**Ground rules for this repo (from CLAUDE.md; violating them is a review finding):**
- `pnpm`, never `npx`/`npm`. Never `--no-verify`. After every `git commit`, confirm HEAD moved (`git log --oneline -1`): the Biome pre-commit hook can fail silently.
- Calendar dates (`nextDueOn`, `@db.Date`) are read in UTC and never run through a timezone. Instants (`lastCompletedOn`, `completedOn`, `lastUsedAt`, `now`) go through the house tz to find their day: `startOfDayUtc(instant, tz)`.
- Dev infra is down by default: `docker compose up -d --wait db meilisearch` before migrations / dev / e2e.
- Single test file: `pnpm exec vitest run <path>` (not `pnpm test:unit <path>`, which widens the run).

---

## File map

| File | Status | Responsibility |
|---|---|---|
| `prisma/schema.prisma` | modify | `ReminderWebhook` model + back-relations on `Reminder` and `User` |
| `prisma/migrations/<ts>_reminder_webhooks/migration.sql` | create (generated) | table + indexes + FKs |
| `lib/reminders/webhook-token.ts` | create | `generateWebhookToken()`, `hashWebhookToken()` |
| `lib/reminders/webhook-token.test.ts` | create | unit |
| `lib/reminders/complete.ts` | create | `completeTargets()` (tx body), `revalidateReminderPaths()`, `isCompletedOnHouseDay()`, `webhookCompletionNotes()`. **No `'use server'`.** |
| `lib/reminders/complete.test.ts` | create | unit for the two pure helpers |
| `lib/reminders/actions.ts` | modify | `completeReminder` delegates to `completeTargets`; imports moved `revalidateReminderPaths`; new `createReminderWebhook` / `revokeReminderWebhook` |
| `lib/reminders/schema.ts` | modify | `reminderWebhookBodySchema`, `reminderWebhookActionSchema` |
| `lib/reminders/schema.test.ts` | modify | unit for the two schemas |
| `lib/reminders/queries.ts` | modify | `getReminderWebhook(reminderId)` |
| `app/api/reminders/hooks/[token]/route.ts` | create | the POST handler; exports **only** `POST` |
| `lib/log-scrub.ts` + `lib/log-scrub.test.ts` | modify | mask `/api/reminders/hooks/<token>` |
| `lib/observability/sentry-options.test.ts` | modify | Sentry event scrub covers the new path |
| `components/reminders/ReminderWebhookCard.tsx` | create | `'use client'` card: off / on / just-generated states |
| `components/reminders/ReminderWebhookCard.test.tsx` | create | jsdom component test |
| `app/(app)/reminders/[id]/page.tsx` | modify | render the card, inject actions as props |
| `tests/integration/reminder-webhook-actions.test.ts` | create | create/regenerate/revoke actions |
| `tests/integration/reminder-webhook-route.test.ts` | create | route behavior against real Postgres |
| `tests/e2e/reminder-webhook.spec.ts` | create | enable → POST → see completion |
| `docs/README.md` | modify | "Reminder webhooks" section with HA example |

---

### Task 1: `ReminderWebhook` model and migration

**Files:**
- Modify: `prisma/schema.prisma` (model `User` ~line 30–55, model `Reminder` ~line 548–568)
- Create: `prisma/migrations/<timestamp>_reminder_webhooks/migration.sql` (generated)

- [ ] **Step 1: Add the model and back-relations**

In `prisma/schema.prisma`, add after `model ReminderCompletion { … }`:

```prisma
// Inbound completion webhook: one optional capability URL per reminder.
// Only sha256(token) is stored; the plaintext is shown once at creation.
// Completions are attributed to createdById, and the route refuses the token
// once that user is no longer in the reminder's notifyUserIds.
model ReminderWebhook {
  id          String    @id @default(cuid())
  reminderId  String    @unique
  tokenHash   String    @unique
  createdById String
  createdAt   DateTime  @default(now())
  // An instant, NOT a calendar date: stays out of CALENDAR_DATE_FIELDS.
  lastUsedAt  DateTime?

  reminder    Reminder  @relation(fields: [reminderId], references: [id], onDelete: Cascade)
  createdBy   User      @relation(fields: [createdById], references: [id], onDelete: Cascade)

  @@index([createdById])
  @@map("reminder_webhooks")
}
```

In `model Reminder`, after `notificationLogs NotificationLog[]`, add:

```prisma
  webhook                 ReminderWebhook?
```

In `model User`, after `reminderCompletions ReminderCompletion[]`, add:

```prisma
  reminderWebhooks ReminderWebhook[]
```

- [ ] **Step 2: Generate the migration (create-only) and inspect it**

```bash
docker compose up -d --wait db meilisearch
pnpm exec prisma migrate dev --create-only --name reminder_webhooks
```

If it prompts to reset because of drift, answer yes: the dev DB is disposable. Then open the new `migration.sql`. It must contain **only** `CREATE TABLE "reminder_webhooks"`, its unique indexes on `reminderId` and `tokenHash`, the `createdById` index, and two `ADD CONSTRAINT … FOREIGN KEY … ON DELETE CASCADE`. If it contains **any** `DROP` (XOR `CHECK` constraints, `NULLS NOT DISTINCT` unique indexes, the IVFFlat index on `embeddings`), delete those lines: Prisma cannot model them and wants to remove them.

- [ ] **Step 3: Apply and regenerate the client**

```bash
pnpm exec prisma migrate deploy
pnpm db:generate
pnpm typecheck
```

Expected: migrate reports 1 migration applied; typecheck passes.

- [ ] **Step 4: Confirm the calendar-date guard test still passes**

`lib/calendar-date-guard.test.ts` compares its map with the schema's `@db.Date` columns. `lastUsedAt` is not `@db.Date`, so nothing should change:

```bash
pnpm exec vitest run lib/calendar-date-guard.test.ts
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add prisma/schema.prisma prisma/migrations
git commit -m "feat(reminders): add ReminderWebhook model"
git log --oneline -1
```

---

### Task 2: Token helpers

**Files:**
- Create: `lib/reminders/webhook-token.ts`
- Test: `lib/reminders/webhook-token.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// lib/reminders/webhook-token.test.ts
import { describe, expect, it } from 'vitest';
import { generateWebhookToken, hashWebhookToken } from './webhook-token';

describe('webhook tokens', () => {
  it('generates 32-char base64url tokens (192 bits) that differ each call', () => {
    const a = generateWebhookToken();
    const b = generateWebhookToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(a).not.toBe(b);
  });

  it('hashes to a stable 64-char lowercase hex sha256', () => {
    const h = hashWebhookToken('abc');
    expect(h).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(hashWebhookToken('abc')).toBe(h);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `pnpm exec vitest run lib/reminders/webhook-token.test.ts`
Expected: FAIL, `Cannot find module './webhook-token'` or similar.

- [ ] **Step 3: Implement**

```ts
// lib/reminders/webhook-token.ts
import { createHash, randomBytes } from 'node:crypto';

/** 24 random bytes → 32 base64url chars. Same generator as User.icsToken. */
export function generateWebhookToken(): string {
  return randomBytes(24).toString('base64url');
}

/**
 * What ReminderWebhook.tokenHash stores. A plain sha256 is enough: the token is
 * 192 bits of randomness, so there is nothing for a salt or KDF to protect, and
 * a unique-index lookup on the hash gives an attacker no usable timing signal.
 */
export function hashWebhookToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
```

- [ ] **Step 4: Run it to verify it passes**

Run: `pnpm exec vitest run lib/reminders/webhook-token.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add lib/reminders/webhook-token.ts lib/reminders/webhook-token.test.ts
git commit -m "feat(reminders): webhook token generate/hash helpers"
git log --oneline -1
```

---

### Task 3: Schemas for the webhook body and actions

**Files:**
- Modify: `lib/reminders/schema.ts` (append at end)
- Test: `lib/reminders/schema.test.ts` (append a `describe`)

- [ ] **Step 1: Write the failing tests**

Append to `lib/reminders/schema.test.ts` (extend its existing import from `./schema` with the two new names):

```ts
describe('reminderWebhookBodySchema', () => {
  it('accepts an empty object', () => {
    expect(reminderWebhookBodySchema.safeParse({}).success).toBe(true);
  });
  it('accepts notes', () => {
    const r = reminderWebhookBodySchema.safeParse({ notes: 'Closed in 11s' });
    expect(r.success && r.data.notes).toBe('Closed in 11s');
  });
  it('rejects notes over 2000 chars', () => {
    expect(reminderWebhookBodySchema.safeParse({ notes: 'x'.repeat(2001) }).success).toBe(false);
  });
  it('rejects unknown keys (strict)', () => {
    expect(reminderWebhookBodySchema.safeParse({ notes: 'a', status: 'failed' }).success).toBe(
      false,
    );
  });
});

describe('reminderWebhookActionSchema', () => {
  it('requires a non-empty reminderId', () => {
    expect(reminderWebhookActionSchema.safeParse({ reminderId: 'r1' }).success).toBe(true);
    expect(reminderWebhookActionSchema.safeParse({ reminderId: '' }).success).toBe(false);
    expect(reminderWebhookActionSchema.safeParse({}).success).toBe(false);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm exec vitest run lib/reminders/schema.test.ts`
Expected: FAIL, the new exports don't exist.

- [ ] **Step 3: Implement**

Append to `lib/reminders/schema.ts`:

```ts
/**
 * Body of POST /api/reminders/hooks/[token]. Optional notes only. Strict, so
 * an unknown key (e.g. a caller expecting failure reporting, which is out of
 * scope) is a 400 instead of being silently ignored.
 */
export const reminderWebhookBodySchema = z
  .object({ notes: z.string().max(2000).optional() })
  .strict();

/** Input to createReminderWebhook / revokeReminderWebhook. */
export const reminderWebhookActionSchema = z.object({ reminderId: z.string().min(1) });
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm exec vitest run lib/reminders/schema.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/reminders/schema.ts lib/reminders/schema.test.ts
git commit -m "feat(reminders): webhook body and action schemas"
git log --oneline -1
```

---

### Task 4: Pure helpers in `lib/reminders/complete.ts`

This task creates the file with the two **pure** helpers (TDD). Task 5 moves the transaction body and revalidation into it.

**Files:**
- Create: `lib/reminders/complete.ts`
- Test: `lib/reminders/complete.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
// lib/reminders/complete.test.ts
import { describe, expect, it } from 'vitest';
import { startOfDayUtc } from '@/lib/time/tz';
import { isCompletedOnHouseDay, webhookCompletionNotes } from './complete';

const CHI = 'America/Chicago';

describe('isCompletedOnHouseDay', () => {
  // 20:30 CDT Tue Jul 14 2026 is already Jul 15 in UTC: the window where the
  // calendar-date-vs-instant bug class bites.
  const EVENING_JUL_14_CHI = new Date('2026-07-15T01:30:00Z');
  const todayJul14 = startOfDayUtc(new Date('2026-07-14T18:00:00Z'), CHI);
  const todayJul15 = startOfDayUtc(new Date('2026-07-15T18:00:00Z'), CHI);

  it('is false when never completed', () => {
    expect(isCompletedOnHouseDay(null, todayJul14, CHI)).toBe(false);
  });

  it('reads the completion instant through the house tz (evening Chicago = Jul 14)', () => {
    expect(isCompletedOnHouseDay(EVENING_JUL_14_CHI, todayJul14, CHI)).toBe(true);
    expect(isCompletedOnHouseDay(EVENING_JUL_14_CHI, todayJul15, CHI)).toBe(false);
  });

  it('is false for a completion on an earlier house day', () => {
    expect(isCompletedOnHouseDay(new Date('2026-07-13T15:00:00Z'), todayJul14, CHI)).toBe(false);
  });
});

describe('webhookCompletionNotes', () => {
  it('uses the bare prefix with no notes', () => {
    expect(webhookCompletionNotes(undefined)).toBe('Completed via webhook');
  });
  it('treats empty and whitespace-only notes as none', () => {
    expect(webhookCompletionNotes('')).toBe('Completed via webhook');
    expect(webhookCompletionNotes('   ')).toBe('Completed via webhook');
  });
  it('appends trimmed notes after an em dash', () => {
    expect(webhookCompletionNotes('  Closed in 11s ')).toBe('Completed via webhook — Closed in 11s');
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm exec vitest run lib/reminders/complete.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

```ts
// lib/reminders/complete.ts
//
// Shared completion logic for the completeReminder server action and the
// inbound webhook route. Deliberately NOT 'use server': with the directive
// every export here would become a client-callable server action.
import { type CalendarDate, startOfDayUtc } from '@/lib/time/tz';

/**
 * Was this target already completed on the given house day?
 * `lastCompletedOn` is an INSTANT, so it goes through the house tz. Never
 * compare `nextDueOn` here: it's a calendar date, and completing has already
 * moved it forward.
 */
export function isCompletedOnHouseDay(
  lastCompletedOn: Date | null,
  today: CalendarDate,
  tz: string,
): boolean {
  if (!lastCompletedOn) return false;
  return startOfDayUtc(lastCompletedOn, tz).getTime() === today.getTime();
}

const WEBHOOK_NOTES_PREFIX = 'Completed via webhook';

/** Completion notes for a webhook hit. HA's template always sends `notes`, often "". */
export function webhookCompletionNotes(notes: string | undefined): string {
  const trimmed = notes?.trim();
  return trimmed ? `${WEBHOOK_NOTES_PREFIX} — ${trimmed}` : WEBHOOK_NOTES_PREFIX;
}
```

If `startOfDayUtc` rejects a plain `Date` at the type level (its param is `Instant = Date & { [brand]?: never }`, and a plain `Date` should be assignable), keep the `Date | null` parameter and let typecheck confirm.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm exec vitest run lib/reminders/complete.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add lib/reminders/complete.ts lib/reminders/complete.test.ts
git commit -m "feat(reminders): same-house-day and webhook-notes helpers"
git log --oneline -1
```

---

### Task 5: Extract `completeTargets` and `revalidateReminderPaths` into `complete.ts`

A pure refactor plus one behavior addition (`/chores` revalidation). The existing integration tests are the safety net. Run them **before** and **after**.

**Files:**
- Modify: `lib/reminders/complete.ts`
- Modify: `lib/reminders/actions.ts` (lines 29–41 `revalidateReminderPaths`; 429–549 `completeReminder`)

- [ ] **Step 1: Baseline the existing completion tests (they must pass now)**

```bash
pnpm exec vitest run tests/integration/reminder-completion-house-day.test.ts tests/integration/reminder-per-target-completion.test.ts tests/integration/reminder-multi-target.test.ts tests/integration/reminders.test.ts tests/integration/reminders-auth.test.ts tests/integration/parts-target-reconciliation.test.ts tests/integration/reminders-chores-optional-targets.test.ts
```

Expected: all PASS. `parts-target-reconciliation.test.ts` (~line 142) holds the `autoCreateServiceRecord` + part-target case the spec calls out. If any fail before you touch anything, stop and report: don't refactor on a red baseline.

- [ ] **Step 2: Add the transaction body and revalidation to `complete.ts`**

Add these imports at the top of `lib/reminders/complete.ts` (merge with the existing `@/lib/time/tz` import):

```ts
import { createId } from '@paralleldrive/cuid2';
import { revalidatePath } from 'next/cache';
import type { z } from 'zod';
import type { TransactionClient } from '@/lib/db';
import type { completeReminderSchema } from './schema';
```

Append:

```ts
// Not exported: only this module uses them, and knip flags unused exports.
type CompletableTarget = {
  id: string;
  itemId: string | null;
  systemId: string | null;
  partId: string | null;
};

type CompletionServiceRecord = NonNullable<
  z.infer<typeof completeReminderSchema>['serviceRecord']
>;

/**
 * Per-target body of a completion, run inside the caller's transaction.
 * For each target: write a ReminderCompletion, advance the target, and (only
 * when `serviceRecord` is given) create a ServiceRecord mirroring the target's
 * parent. Callers own auth, target selection, `today`/`nextDueOn`, and
 * post-commit side effects.
 *
 * `now` is an instant (completedOn, lastCompletedOn); `today` is the house day
 * (performedOn). Don't swap them: see the calendar-date rule in lib/time/tz.ts.
 */
export async function completeTargets(
  tx: TransactionClient,
  args: {
    reminderId: string;
    targets: CompletableTarget[];
    userId: string;
    now: Date;
    today: CalendarDate;
    nextDueOn: CalendarDate;
    notes: string | null;
    serviceRecord?: CompletionServiceRecord;
  },
): Promise<{ serviceRecordIds: string[] }> {
  const { reminderId, targets, userId, now, today, nextDueOn, notes, serviceRecord } = args;
  const serviceRecordIds: string[] = [];

  for (const target of targets) {
    const completion = await tx.reminderCompletion.create({
      data: {
        id: createId(),
        reminderId,
        targetId: target.id,
        completedById: userId,
        completedOn: now,
        notes,
      },
      select: { id: true },
    });

    await tx.reminderTarget.update({
      where: { id: target.id },
      data: { lastCompletedOn: now, nextDueOn },
    });

    if (serviceRecord) {
      // <<< MOVE the existing comment block from actions.ts verbatim here >>>
      const sr = await tx.serviceRecord.create({
        data: {
          // <<< MOVE the existing performedOn comment verbatim here >>>
          performedOn: today,
          summary: serviceRecord.summary,
          notes: serviceRecord.notes || null,
          cost: serviceRecord.cost,
          vendorId: serviceRecord.vendorId ?? null,
          targets: {
            create: [
              {
                itemId: target.itemId ?? null,
                systemId: target.systemId ?? null,
                partId: target.partId ?? null,
              },
            ],
          },
        },
        select: { id: true },
      });
      await tx.reminderCompletion.update({
        where: { id: completion.id },
        data: { createdServiceRecordId: sr.id },
      });
      serviceRecordIds.push(sr.id);
    }
  }

  return { serviceRecordIds };
}

/**
 * Pages showing a reminder's due state. Lives here, not in actions.ts:
 * that module is 'use server', which only allows async exports, and an async
 * export would be a client-callable action that revalidates arbitrary paths.
 */
export function revalidateReminderPaths(
  targets: { itemId: string | null; systemId: string | null; partId: string | null }[],
  reminderId: string,
) {
  revalidatePath('/reminders');
  // Chores share /reminders/[id] but have their own list page.
  revalidatePath('/chores');
  revalidatePath(`/reminders/${reminderId}`);
  revalidatePath('/dashboard');
  for (const t of targets) {
    if (t.itemId) revalidatePath(`/items/${t.itemId}`);
    if (t.systemId) revalidatePath(`/systems/${t.systemId}`);
    if (t.partId) revalidatePath(`/parts/${t.partId}`);
  }
}
```

The two `<<< MOVE … >>>` markers mean: cut the existing comments (the "Mirror the target's parent … XOR" block and the "A calendar date, like every other performedOn …" block) out of `actions.ts` and paste them here unchanged. They explain real bugs; don't drop them.

- [ ] **Step 3: Rewire `actions.ts`**

1. Delete the local `function revalidateReminderPaths(...) { … }` (lines ~29–41).
2. Add the import `import { completeTargets, revalidateReminderPaths } from './complete';`. Every existing caller of `revalidateReminderPaths` keeps working unchanged.
3. In `completeReminder`, replace the whole `const completionToServiceRecord = new Map…` line, the `await prisma.$transaction(async (tx) => { for … })` block, and the `for (const srId of completionToServiceRecord.values())` loop with:

```ts
  const selectedTargets = selectedIds.flatMap((tid) => {
    const t = targetById.get(tid);
    return t ? [t] : [];
  });

  const { serviceRecordIds } = await prisma.$transaction((tx) =>
    completeTargets(tx, {
      reminderId: id,
      targets: selectedTargets,
      userId,
      now,
      today,
      nextDueOn,
      notes: notes || null,
      serviceRecord: reminder.autoCreateServiceRecord ? serviceRecord : undefined,
    }),
  );

  for (const srId of serviceRecordIds) {
    await enqueueSearchIndex('service', srId, 'upsert');
    await enqueueEmbed('SERVICE_RECORD', srId);
  }
```

4. Remove the now-unused imports from `actions.ts`: **`createId`** (`@paralleldrive/cuid2`; only the moved loop used it) and **`revalidatePath`** (`next/cache`; only the deleted local `revalidateReminderPaths` used it). `biome.json` sets `noUnusedImports: "error"`, so leaving either fails Step 4 and the pre-commit hook. Confirm with `grep -n "createId\|revalidatePath(" lib/reminders/actions.ts` (expect no matches). Task 7 re-adds `revalidatePath`.

- [ ] **Step 4: Typecheck, lint, and re-run the baseline**

```bash
pnpm typecheck
pnpm exec biome check lib/reminders
pnpm exec vitest run lib/reminders tests/integration/reminder-completion-house-day.test.ts tests/integration/reminder-per-target-completion.test.ts tests/integration/reminder-multi-target.test.ts tests/integration/reminders.test.ts tests/integration/reminders-auth.test.ts tests/integration/parts-target-reconciliation.test.ts tests/integration/reminders-chores-optional-targets.test.ts
```

Expected: all PASS, the same set as Step 1.

- [ ] **Step 5: Commit**

```bash
git add lib/reminders/complete.ts lib/reminders/actions.ts
git commit -m "refactor(reminders): extract completeTargets + revalidateReminderPaths; revalidate /chores"
git log --oneline -1
```

---

### Task 6: Mask the webhook token in logs and Sentry

**Files:**
- Modify: `lib/log-scrub.ts:29-32`
- Test: `lib/log-scrub.test.ts` (~line 40), `lib/observability/sentry-options.test.ts`

- [ ] **Step 1: Write the failing tests**

In `lib/log-scrub.test.ts`, next to the existing `'masks the capability token in the calendar and inbound-email routes'` test, add:

```ts
  it('masks the capability token in the reminder webhook route', () => {
    expect(scrubSecrets('POST /api/reminders/hooks/Abc_def-123456789012345678901234')).toBe(
      'POST /api/reminders/hooks/***',
    );
    expect(scrubSecrets('https://hm.example/api/reminders/hooks/tok3n?x=1')).toBe(
      'https://hm.example/api/reminders/hooks/***?x=1',
    );
    // Other /api/reminders paths are not credentials and stay readable.
    expect(scrubSecrets('/api/reminders/other')).toBe('/api/reminders/other');
  });
```

In `lib/observability/sentry-options.test.ts`, add a test beside the existing `transaction` one (~line 59):

```ts
  it('masks the reminder webhook token in transaction and request_path', () => {
    const out = scrubEvent({
      transaction: 'POST /api/reminders/hooks/hookTok3nValue',
      contexts: { nextjs: { request_path: '/api/reminders/hooks/hookTok3nValue' } },
    });
    expect(out.transaction).toBe('POST /api/reminders/hooks/***');
    expect(out.contexts.nextjs.request_path).toBe('/api/reminders/hooks/***');
  });
```

(Match the surrounding file's typing of `scrubEvent` input. If the neighbouring tests cast the event, cast the same way.)

- [ ] **Step 2: Run to verify failure**

Run: `pnpm exec vitest run lib/log-scrub.test.ts lib/observability/sentry-options.test.ts`
Expected: the two new tests FAIL (token still visible).

- [ ] **Step 3: Implement**

In `lib/log-scrub.ts`, change the comment and pattern:

```ts
  // Capability tokens in the public token-scoped routes. The path segment IS
  // the credential (the calendar feed's icsToken, the inbound email webhook's
  // token, a reminder completion webhook's token), and request paths reach
  // error reports via onRequestError.
  [/(\/api\/(?:calendar|inbound-email|reminders\/hooks)\/)[^\s/?#"']+/g, '$1***'],
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm exec vitest run lib/log-scrub.test.ts lib/observability/sentry-options.test.ts`
Expected: PASS, including the existing ReDoS/timing tests.

- [ ] **Step 5: Commit**

```bash
git add lib/log-scrub.ts lib/log-scrub.test.ts lib/observability/sentry-options.test.ts
git commit -m "feat(observability): scrub reminder webhook tokens from logs and Sentry"
git log --oneline -1
```

---

### Task 7: `createReminderWebhook` / `revokeReminderWebhook` actions and the query

**Files:**
- Modify: `lib/reminders/actions.ts` (append two actions)
- Modify: `lib/reminders/queries.ts` (append `getReminderWebhook`)
- Test: `tests/integration/reminder-webhook-actions.test.ts`

- [ ] **Step 1: Write the failing integration test**

```ts
// tests/integration/reminder-webhook-actions.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashWebhookToken } from '@/lib/reminders/webhook-token';
import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

let currentUserId: string | null = null;

vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => (currentUserId ? { user: { id: currentUserId } } : null)),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/search/client', () => ({ enqueueSearchIndex: vi.fn(async () => {}) }));
vi.mock('@/lib/embedding/enqueue', () => ({ enqueueEmbed: vi.fn(async () => {}) }));

let ctx: IntegrationContext;
let actions: typeof import('@/lib/reminders/actions');
let queries: typeof import('@/lib/reminders/queries');
let reminderId: string;

beforeAll(async () => {
  ctx = await setupIntegration();
  actions = await import('@/lib/reminders/actions');
  queries = await import('@/lib/reminders/queries');
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

beforeEach(async () => {
  await ctx.prisma.reminder.deleteMany();
  await ctx.prisma.user.deleteMany();
  await ctx.prisma.user.create({ data: { id: 'u1', email: 'u1@example.com', name: 'U1' } });
  await ctx.prisma.user.create({ data: { id: 'u2', email: 'u2@example.com', name: 'U2' } });
  currentUserId = 'u1';
  const r = await ctx.prisma.reminder.create({
    data: {
      title: 'Exercise water main valve',
      kind: 'CHORE',
      recurrence: { kind: 'interval', every: 6, unit: 'month' },
      notifyUserIds: ['u1'],
    },
  });
  reminderId = r.id;
});

describe('createReminderWebhook', () => {
  it('returns a token and stores only its hash, attributed to the caller', async () => {
    const res = await actions.createReminderWebhook({ reminderId });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const row = await ctx.prisma.reminderWebhook.findUniqueOrThrow({ where: { reminderId } });
    expect(row.tokenHash).toBe(hashWebhookToken(res.data.token));
    expect(row.tokenHash).not.toContain(res.data.token);
    expect(row.createdById).toBe('u1');
    expect(row.lastUsedAt).toBeNull();
  });

  it('regenerating replaces the hash and resets lastUsedAt', async () => {
    const first = await actions.createReminderWebhook({ reminderId });
    await ctx.prisma.reminderWebhook.update({
      where: { reminderId },
      data: { lastUsedAt: new Date() },
    });
    const second = await actions.createReminderWebhook({ reminderId });
    if (!first.ok || !second.ok) throw new Error('expected ok');
    expect(second.data.token).not.toBe(first.data.token);
    const row = await ctx.prisma.reminderWebhook.findUniqueOrThrow({ where: { reminderId } });
    expect(row.tokenHash).toBe(hashWebhookToken(second.data.token));
    expect(row.lastUsedAt).toBeNull();
    expect(await ctx.prisma.reminderWebhook.count()).toBe(1);
  });

  it('refuses a user who does not own the reminder', async () => {
    currentUserId = 'u2';
    const res = await actions.createReminderWebhook({ reminderId });
    expect(res).toEqual({ ok: false, formError: 'Not found' });
    expect(await ctx.prisma.reminderWebhook.count()).toBe(0);
  });

  it('refuses when signed out', async () => {
    currentUserId = null;
    expect(await actions.createReminderWebhook({ reminderId })).toEqual({
      ok: false,
      formError: 'Unauthorized',
    });
  });

  it('returns field errors for bad input', async () => {
    const res = await actions.createReminderWebhook({});
    expect(res.ok).toBe(false);
    expect(!res.ok && res.fieldErrors?.reminderId).toBeTruthy();
  });
});

describe('revokeReminderWebhook', () => {
  it('deletes the webhook', async () => {
    await actions.createReminderWebhook({ reminderId });
    expect(await actions.revokeReminderWebhook({ reminderId })).toEqual({
      ok: true,
      data: undefined,
    });
    expect(await ctx.prisma.reminderWebhook.count()).toBe(0);
  });

  it('is a no-op success when none exists', async () => {
    expect((await actions.revokeReminderWebhook({ reminderId })).ok).toBe(true);
  });

  it('refuses a non-owner', async () => {
    await actions.createReminderWebhook({ reminderId });
    currentUserId = 'u2';
    expect(await actions.revokeReminderWebhook({ reminderId })).toEqual({
      ok: false,
      formError: 'Not found',
    });
    expect(await ctx.prisma.reminderWebhook.count()).toBe(1);
  });
});

describe('getReminderWebhook', () => {
  it('returns metadata without the hash, or null', async () => {
    expect(await queries.getReminderWebhook(reminderId)).toBeNull();
    await actions.createReminderWebhook({ reminderId });
    const w = await queries.getReminderWebhook(reminderId);
    expect(w).toMatchObject({ lastUsedAt: null, createdBy: { name: 'U1' } });
    expect(w).not.toHaveProperty('tokenHash');
  });
});

describe('cascade', () => {
  it('deleting the reminder deletes its webhook', async () => {
    await actions.createReminderWebhook({ reminderId });
    await ctx.prisma.reminder.delete({ where: { id: reminderId } });
    expect(await ctx.prisma.reminderWebhook.count()).toBe(0);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm exec vitest run tests/integration/reminder-webhook-actions.test.ts`
Expected: FAIL, `actions.createReminderWebhook is not a function`.

- [ ] **Step 3: Implement the actions**

In `lib/reminders/actions.ts`, re-add `import { revalidatePath } from 'next/cache';` (Task 5 removed it), extend the `./schema` import with `reminderWebhookActionSchema`, add `import { generateWebhookToken, hashWebhookToken } from './webhook-token';`, and append:

```ts
/**
 * Enable or regenerate a reminder's inbound completion webhook. Returns the
 * plaintext token exactly once; only its sha256 is stored. Regenerating
 * overwrites the hash (the old URL dies immediately) and re-attributes the
 * webhook to the caller.
 */
export async function createReminderWebhook(
  input: unknown,
): Promise<ActionResult<{ token: string }>> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, formError: 'Unauthorized' };
  const userId = session.user.id;

  const parsed = reminderWebhookActionSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      fieldErrors: parsed.error.flatten().fieldErrors as Record<string, string[]>,
    };
  }
  const { reminderId } = parsed.data;

  const reminder = await prisma.reminder.findFirst({
    where: ownedReminderWhere(reminderId, userId),
    select: { id: true },
  });
  if (!reminder) return { ok: false, formError: 'Not found' };

  const token = generateWebhookToken();
  const tokenHash = hashWebhookToken(token);
  await prisma.reminderWebhook.upsert({
    where: { reminderId },
    create: { reminderId, tokenHash, createdById: userId },
    update: { tokenHash, createdById: userId, createdAt: new Date(), lastUsedAt: null },
  });

  revalidatePath(`/reminders/${reminderId}`);
  return { ok: true, data: { token } };
}

export async function revokeReminderWebhook(input: unknown): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, formError: 'Unauthorized' };

  const parsed = reminderWebhookActionSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      fieldErrors: parsed.error.flatten().fieldErrors as Record<string, string[]>,
    };
  }
  const { reminderId } = parsed.data;

  const reminder = await prisma.reminder.findFirst({
    where: ownedReminderWhere(reminderId, session.user.id),
    select: { id: true },
  });
  if (!reminder) return { ok: false, formError: 'Not found' };

  await prisma.reminderWebhook.deleteMany({ where: { reminderId } });
  revalidatePath(`/reminders/${reminderId}`);
  return { ok: true, data: undefined };
}
```

Check how existing `Promise<ActionResult>` actions in this file (e.g. `deleteReminder`) return success (`{ ok: true, data: undefined }` vs `{ ok: true } as …`) and match that exactly; adjust the test's `toEqual` if the convention differs.

- [ ] **Step 4: Implement the query**

Append to `lib/reminders/queries.ts`:

```ts
/** Webhook metadata for the reminder detail card. Never selects tokenHash. */
export async function getReminderWebhook(reminderId: string) {
  return prisma.reminderWebhook.findUnique({
    where: { reminderId },
    select: {
      createdAt: true,
      lastUsedAt: true,
      createdBy: { select: { name: true, email: true } },
    },
  });
}
```

- [ ] **Step 5: Run to verify pass**

Run: `pnpm exec vitest run tests/integration/reminder-webhook-actions.test.ts`
Expected: PASS (10 tests).

- [ ] **Step 6: Commit**

```bash
git add lib/reminders/actions.ts lib/reminders/queries.ts tests/integration/reminder-webhook-actions.test.ts
git commit -m "feat(reminders): create/revoke webhook actions and metadata query"
git log --oneline -1
```

---

### Task 8: The webhook route

**Files:**
- Create: `app/api/reminders/hooks/[token]/route.ts`
- Test: `tests/integration/reminder-webhook-route.test.ts`

- [ ] **Step 1: Write the failing integration test**

```ts
// tests/integration/reminder-webhook-route.test.ts
import { revalidatePath } from 'next/cache';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateWebhookToken, hashWebhookToken } from '@/lib/reminders/webhook-token';
import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/search/client', () => ({ enqueueSearchIndex: vi.fn(async () => {}) }));
vi.mock('@/lib/embedding/enqueue', () => ({ enqueueEmbed: vi.fn(async () => {}) }));

let ctx: IntegrationContext;
let POST: typeof import('@/app/api/reminders/hooks/[token]/route').POST;
let itemId: string;

// 20:00 CDT Tue Jul 14 2026 (already Jul 15 in UTC).
const EVENING_IN_CHICAGO = new Date('2026-07-15T01:00:00Z');
const JUL_14 = new Date(Date.UTC(2026, 6, 14));

beforeAll(async () => {
  ctx = await setupIntegration();
  POST = (await import('@/app/api/reminders/hooks/[token]/route')).POST;
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EVENING_IN_CHICAGO);
  vi.mocked(revalidatePath).mockClear();

  await ctx.prisma.reminderCompletion.deleteMany();
  await ctx.prisma.reminder.deleteMany();
  await ctx.prisma.item.deleteMany();
  await ctx.prisma.user.deleteMany();
  await ctx.prisma.houseProfile.deleteMany();
  await ctx.prisma.houseProfile.create({ data: { timezone: 'America/Chicago' } });
  await ctx.prisma.user.create({ data: { id: 'u1', email: 'u1@example.com', name: 'U1' } });
  const cat = await ctx.prisma.category.upsert({
    where: { slug: 'reminder-webhook-route' },
    create: { slug: 'reminder-webhook-route', name: 'RWR', sortOrder: 97 },
    update: {},
  });
  itemId = (await ctx.prisma.item.create({ data: { name: 'Water main', categoryId: cat.id } }))
    .id;
});

afterEach(() => {
  vi.useRealTimers();
});

async function seed(opts: { kind?: 'REMINDER' | 'CHORE'; active?: boolean; targets?: boolean } = {}) {
  const token = generateWebhookToken();
  const r = await ctx.prisma.reminder.create({
    data: {
      title: 'Exercise water main valve',
      kind: opts.kind ?? 'REMINDER',
      active: opts.active ?? true,
      recurrence: { kind: 'interval', every: 30, unit: 'day' },
      notifyUserIds: ['u1'],
      ...(opts.targets === false
        ? {}
        : { targets: { create: [{ itemId, nextDueOn: JUL_14 }] } }),
      webhook: { create: { tokenHash: hashWebhookToken(token), createdById: 'u1' } },
    },
  });
  return { token, reminderId: r.id };
}

function call(token: string, body?: string) {
  return POST(
    new Request(`http://test/api/reminders/hooks/${token}`, {
      method: 'POST',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body,
    }),
    { params: Promise.resolve({ token }) },
  );
}

describe('POST /api/reminders/hooks/[token]', () => {
  it('completes every target, attributed to the creator, from the house day', async () => {
    const { token, reminderId } = await seed();
    const res = await call(token);
    expect(res.status).toBe(200);
    // House day is Jul 14 (evening Chicago), +30 days = Aug 13.
    expect(await res.json()).toEqual({ ok: true, completed: 1, nextDueOn: '2026-08-13' });

    const completions = await ctx.prisma.reminderCompletion.findMany({ where: { reminderId } });
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({
      completedById: 'u1',
      notes: 'Completed via webhook',
    });
    expect(completions[0].completedOn.getTime()).toBe(EVENING_IN_CHICAGO.getTime());

    const hook = await ctx.prisma.reminderWebhook.findUniqueOrThrow({ where: { reminderId } });
    expect(hook.lastUsedAt?.getTime()).toBe(EVENING_IN_CHICAGO.getTime());
  });

  it('appends caller notes; empty notes give the bare prefix', async () => {
    const a = await seed();
    await call(a.token, JSON.stringify({ notes: 'Closed in 11s' }));
    expect(
      (await ctx.prisma.reminderCompletion.findFirstOrThrow({ where: { reminderId: a.reminderId } }))
        .notes,
    ).toBe('Completed via webhook — Closed in 11s');

    const b = await seed();
    await call(b.token, JSON.stringify({ notes: '  ' }));
    expect(
      (await ctx.prisma.reminderCompletion.findFirstOrThrow({ where: { reminderId: b.reminderId } }))
        .notes,
    ).toBe('Completed via webhook');
  });

  it('a second hit the same house day writes nothing and reports the stored due date', async () => {
    const { token, reminderId } = await seed();
    await call(token);
    const lastUsed = (await ctx.prisma.reminderWebhook.findUniqueOrThrow({ where: { reminderId } }))
      .lastUsedAt;

    vi.setSystemTime(new Date('2026-07-15T03:00:00Z')); // 22:00 CDT, still Jul 14
    const res = await call(token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, alreadyCompleted: true, nextDueOn: '2026-08-13' });
    expect(await ctx.prisma.reminderCompletion.count({ where: { reminderId } })).toBe(1);
    expect(
      (await ctx.prisma.reminderWebhook.findUniqueOrThrow({ where: { reminderId } })).lastUsedAt,
    ).toEqual(lastUsed);
  });

  it('completes again on the next house day', async () => {
    const { token, reminderId } = await seed();
    await call(token);
    vi.setSystemTime(new Date('2026-07-15T18:00:00Z')); // Jul 15 midday Chicago
    const res = await call(token);
    expect(await res.json()).toMatchObject({ ok: true, completed: 1 });
    expect(await ctx.prisma.reminderCompletion.count({ where: { reminderId } })).toBe(2);
  });

  it('404s an unknown token', async () => {
    await seed();
    expect((await call(generateWebhookToken())).status).toBe(404);
  });

  it('404s once the creator is no longer an owner', async () => {
    const { token, reminderId } = await seed();
    await ctx.prisma.reminder.update({ where: { id: reminderId }, data: { notifyUserIds: [] } });
    expect((await call(token)).status).toBe(404);
    expect(await ctx.prisma.reminderCompletion.count()).toBe(0);
  });

  it('409s an inactive reminder', async () => {
    const { token } = await seed({ active: false });
    expect((await call(token)).status).toBe(409);
  });

  it('409s a chore with no targets', async () => {
    const { token } = await seed({ kind: 'CHORE', targets: false });
    expect((await call(token)).status).toBe(409);
  });

  it('400s malformed JSON and unknown keys', async () => {
    const { token } = await seed();
    expect((await call(token, '{not json')).status).toBe(400);
    expect((await call(token, JSON.stringify({ status: 'failed' }))).status).toBe(400);
    expect(await ctx.prisma.reminderCompletion.count()).toBe(0);
  });

  it('revalidates /chores and the reminder page', async () => {
    const { token, reminderId } = await seed({ kind: 'CHORE' });
    await call(token);
    const paths = vi.mocked(revalidatePath).mock.calls.map((c) => c[0]);
    expect(paths).toEqual(expect.arrayContaining(['/chores', `/reminders/${reminderId}`]));
  });

  it('a regenerated token replaces the old one', async () => {
    const { token: oldToken, reminderId } = await seed();
    const newToken = generateWebhookToken();
    await ctx.prisma.reminderWebhook.update({
      where: { reminderId },
      data: { tokenHash: hashWebhookToken(newToken) },
    });
    expect((await call(oldToken)).status).toBe(404);
    expect((await call(newToken)).status).toBe(200);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm exec vitest run tests/integration/reminder-webhook-route.test.ts`
Expected: FAIL, cannot resolve `@/app/api/reminders/hooks/[token]/route`.

- [ ] **Step 3: Implement the route**

```ts
// app/api/reminders/hooks/[token]/route.ts
//
// Public, token-scoped: the path segment IS the credential (only its sha256 is
// stored). Like calendar/[token], an unknown token and a token whose creator
// lost access give the same 404. Export ONLY `POST`: Next's route type
// validation rejects other exports, and that fails only at `next build`.
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getHouseTimezone } from '@/lib/house-profile/queries';
import { getLogger } from '@/lib/logger';
import {
  completeTargets,
  isCompletedOnHouseDay,
  revalidateReminderPaths,
  webhookCompletionNotes,
} from '@/lib/reminders/complete';
import { computeNextDueOn } from '@/lib/reminders/recurrence';
import { parseRecurrence, reminderWebhookBodySchema } from '@/lib/reminders/schema';
import { hashWebhookToken } from '@/lib/reminders/webhook-token';
import { enqueueSearchIndex } from '@/lib/search/client';
import { startOfDayUtc } from '@/lib/time/tz';

const log = getLogger('reminder-webhook');

/** A calendar date as YYYY-MM-DD, read in UTC (never through a tz). */
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;

  const hook = await prisma.reminderWebhook.findUnique({
    where: { tokenHash: hashWebhookToken(token) },
    select: {
      id: true,
      createdById: true,
      reminder: {
        select: {
          id: true,
          active: true,
          notifyUserIds: true,
          recurrence: true,
          targets: {
            select: {
              id: true,
              itemId: true,
              systemId: true,
              partId: true,
              lastCompletedOn: true,
              nextDueOn: true,
            },
            orderBy: { nextDueOn: 'asc' },
          },
        },
      },
    },
  });

  if (!hook || !hook.reminder.notifyUserIds.includes(hook.createdById)) {
    log.warn({ found: Boolean(hook) }, 'reminder-webhook: unknown token or creator lost access');
    return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 });
  }
  const { reminder } = hook;

  if (!reminder.active || reminder.targets.length === 0) {
    log.warn({ reminderId: reminder.id }, 'reminder-webhook: reminder inactive or has no targets');
    return NextResponse.json(
      {
        ok: false,
        error: reminder.active ? 'Reminder has no targets' : 'Reminder is inactive',
      },
      { status: 409 },
    );
  }

  let body: unknown = {};
  const raw = await req.text();
  if (raw.trim() !== '') {
    try {
      body = JSON.parse(raw);
    } catch {
      log.warn({ reminderId: reminder.id }, 'reminder-webhook: invalid JSON');
      return NextResponse.json({ ok: false, error: 'Invalid JSON' }, { status: 400 });
    }
  }
  const parsed = reminderWebhookBodySchema.safeParse(body);
  if (!parsed.success) {
    log.warn({ reminderId: reminder.id }, 'reminder-webhook: invalid body');
    return NextResponse.json(
      { ok: false, error: 'Invalid body', fieldErrors: parsed.error.flatten().fieldErrors },
      { status: 400 },
    );
  }

  const now = new Date();
  const tz = await getHouseTimezone();
  const today = startOfDayUtc(now, tz);

  const pending = reminder.targets.filter(
    (t) => !isCompletedOnHouseDay(t.lastCompletedOn, today, tz),
  );
  if (pending.length === 0) {
    return NextResponse.json({
      ok: true,
      alreadyCompleted: true,
      nextDueOn: isoDay(reminder.targets[0].nextDueOn),
    });
  }

  const nextDueOn = computeNextDueOn(parseRecurrence(reminder.recurrence), today);

  await prisma.$transaction(async (tx) => {
    await completeTargets(tx, {
      reminderId: reminder.id,
      targets: pending,
      userId: hook.createdById,
      now,
      today,
      nextDueOn,
      notes: webhookCompletionNotes(parsed.data.notes),
    });
    await tx.reminderWebhook.update({ where: { id: hook.id }, data: { lastUsedAt: now } });
  });

  await enqueueSearchIndex('reminder', reminder.id, 'upsert');
  revalidateReminderPaths(reminder.targets, reminder.id);

  log.info({ reminderId: reminder.id, completed: pending.length }, 'reminder-webhook: completed');
  return NextResponse.json({ ok: true, completed: pending.length, nextDueOn: isoDay(nextDueOn) });
}
```

Notes for the implementer:
- Confirm `getLogger` is the export name in `lib/logger.ts` and that its `.warn/.info` take `(obj, msg)` like the inbound-email route does. Adjust if not.
- No `error`-level logs: none of these outcomes is something to investigate, and `error` with an Error becomes a Sentry event (CLAUDE.md "A log level is a reporting decision").
- Never log `token` or `hashWebhookToken(token)`.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm exec vitest run tests/integration/reminder-webhook-route.test.ts`
Expected: PASS (11 tests).

- [ ] **Step 5: Typecheck and commit**

```bash
pnpm typecheck
git add "app/api/reminders/hooks/[token]/route.ts" tests/integration/reminder-webhook-route.test.ts
git commit -m "feat(reminders): inbound completion webhook route"
git log --oneline -1
```

---

### Task 9: Webhook card UI

**Files:**
- Create: `components/reminders/ReminderWebhookCard.tsx`
- Test: `components/reminders/ReminderWebhookCard.test.tsx`
- Modify: `app/(app)/reminders/[id]/page.tsx`

The card is a client component. The server page injects the two actions as props (repo convention: forms/actions are props, not imports), which also makes the component testable without mocking `lib/reminders/actions`.

- [ ] **Step 1: Write the failing component test**

```tsx
// components/reminders/ReminderWebhookCard.test.tsx
// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { expectNoAxeViolations } from '@/tests/a11y/axe';
import { ReminderWebhookCard } from './ReminderWebhookCard';

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const base = {
  reminderId: 'r1',
  appUrl: 'https://hm.example',
  onRevoke: vi.fn(async () => ({ ok: true as const, data: undefined })),
};

describe('ReminderWebhookCard', () => {
  it('off: offers to enable, and shows the URL once after enabling', async () => {
    const onCreate = vi.fn(async () => ({ ok: true as const, data: { token: 'TOKEN123' } }));
    const { container } = render(
      <ReminderWebhookCard {...base} webhook={null} onCreate={onCreate} />,
    );
    await expectNoAxeViolations(container);

    await userEvent.click(screen.getByRole('button', { name: 'Enable webhook' }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledWith({ reminderId: 'r1' }));
    expect(
      await screen.findByDisplayValue('https://hm.example/api/reminders/hooks/TOKEN123'),
    ).toBeInTheDocument();
    expect(screen.getByText(/won.t be shown again/i)).toBeInTheDocument();
    expect(screen.getByText(/rest_command:/)).toBeInTheDocument();
  });

  it('on: shows metadata and never a URL', () => {
    render(
      <ReminderWebhookCard
        {...base}
        onCreate={vi.fn()}
        webhook={{ createdByName: 'Oliver', createdLabel: 'Dec 21, 2026', lastUsedLabel: null }}
      />,
    );
    expect(screen.getByText(/Enabled by Oliver/)).toBeInTheDocument();
    expect(screen.getByText(/never used/i)).toBeInTheDocument();
    expect(screen.queryByDisplayValue(/\/api\/reminders\/hooks\//)).not.toBeInTheDocument();
  });

  it('on: revoke asks for confirmation, then calls onRevoke', async () => {
    render(
      <ReminderWebhookCard
        {...base}
        onCreate={vi.fn()}
        webhook={{ createdByName: 'Oliver', createdLabel: 'Dec 21, 2026', lastUsedLabel: 'Dec 22, 2026' }}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke webhook' }));
    await waitFor(() => expect(base.onRevoke).toHaveBeenCalledWith({ reminderId: 'r1' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it('on: regenerate closes the dialog and reveals the new URL', async () => {
    const onCreate = vi.fn(async () => ({ ok: true as const, data: { token: 'NEWTOKEN' } }));
    render(
      <ReminderWebhookCard
        {...base}
        onCreate={onCreate}
        webhook={{ createdByName: 'Oliver', createdLabel: 'Dec 21, 2026', lastUsedLabel: null }}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Regenerate URL' }));
    expect(
      await screen.findByDisplayValue('https://hm.example/api/reminders/hooks/NEWTOKEN'),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument(),
    );
  });

  it('shows the action error', async () => {
    const onCreate = vi.fn(async () => ({ ok: false as const, formError: 'Not found' }));
    const { toast } = await import('sonner');
    render(<ReminderWebhookCard {...base} webhook={null} onCreate={onCreate} />);
    await userEvent.click(screen.getByRole('button', { name: 'Enable webhook' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not found'));
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm exec vitest run components/reminders/ReminderWebhookCard.test.tsx`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement the card**

```tsx
// components/reminders/ReminderWebhookCard.tsx
'use client';
import { Check, Copy, Webhook } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { toast } from 'sonner';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import type { ActionResult } from '@/lib/result';

type WebhookMeta = {
  createdByName: string;
  createdLabel: string;
  lastUsedLabel: string | null;
};

type Props = {
  reminderId: string;
  appUrl: string;
  webhook: WebhookMeta | null;
  onCreate: (input: unknown) => Promise<ActionResult<{ token: string }>>;
  onRevoke: (input: unknown) => Promise<ActionResult>;
};

function haSnippet(): string {
  return [
    '# configuration.yaml (put the URL above in secrets.yaml as house_manager_webhook)',
    'rest_command:',
    '  complete_reminder:',
    '    url: !secret house_manager_webhook',
    '    method: POST',
    '    content_type: application/json',
    `    payload: '{"notes": {{ (notes | default("")) | to_json }}}'`,
  ].join('\n');
}

export function ReminderWebhookCard({ reminderId, appUrl, webhook, onCreate, onRevoke }: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const url = revealedToken ? `${appUrl}/api/reminders/hooks/${revealedToken}` : null;

  function create() {
    startTransition(async () => {
      const res = await onCreate({ reminderId });
      if (!res.ok) {
        toast.error(res.formError ?? 'Could not create webhook');
        return;
      }
      setRevealedToken(res.data.token);
      router.refresh();
    });
  }

  function revoke() {
    startTransition(async () => {
      const res = await onRevoke({ reminderId });
      if (!res.ok) {
        toast.error(res.formError ?? 'Could not revoke webhook');
        return;
      }
      setRevealedToken(null);
      toast.success('Webhook revoked');
      router.refresh();
    });
  }

  async function copy() {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('Could not copy');
    }
  }

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-sm font-medium">
          <Webhook className="h-4 w-4" /> Webhook
        </CardTitle>
        <CardDescription>
          Let an automation (e.g. Home Assistant) mark this complete with a POST request.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {url && (
          <div className="space-y-2">
            <div className="flex items-stretch gap-2">
              <Input readOnly value={url} className="flex-1 font-mono text-xs" aria-label="Webhook URL" />
              <Button type="button" variant="outline" onClick={copy}>
                {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                {copied ? 'Copied!' : 'Copy'}
              </Button>
            </div>
            <p className="text-muted-foreground">
              Copy it now: it won't be shown again. Anyone with this URL can complete this
              reminder.
            </p>
            <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs">{haSnippet()}</pre>
          </div>
        )}

        {webhook ? (
          <>
            <p className="text-muted-foreground">
              Enabled by {webhook.createdByName} on {webhook.createdLabel} ·{' '}
              {webhook.lastUsedLabel ? `last used ${webhook.lastUsedLabel}` : 'never used'}
            </p>
            <div className="flex gap-2">
              <ConfirmButton
                label="Regenerate"
                title="Regenerate webhook URL?"
                description="The current URL stops working immediately. Update your automation with the new one."
                confirmLabel="Regenerate URL"
                disabled={pending}
                onConfirm={create}
              />
              <ConfirmButton
                label="Revoke"
                title="Revoke webhook?"
                description="The URL stops working immediately. You can enable a new one later."
                confirmLabel="Revoke webhook"
                disabled={pending}
                onConfirm={revoke}
              />
            </div>
          </>
        ) : (
          !url && (
            <Button type="button" variant="outline" onClick={create} disabled={pending}>
              Enable webhook
            </Button>
          )
        )}
      </CardContent>
    </Card>
  );
}

// AlertDialogAction is a plain <Button> and does NOT close the dialog
// (components/ui/alert-dialog.tsx). Control `open` and close it on confirm,
// the same pattern as components/systems/DeleteSystemButton.tsx. Otherwise
// Regenerate leaves the modal sitting over the URL it just revealed.
function ConfirmButton(props: {
  label: string;
  title: string;
  description: string;
  confirmLabel: string;
  disabled: boolean;
  onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger
        render={<Button type="button" variant="outline" disabled={props.disabled} />}
      >
        {props.label}
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{props.title}</AlertDialogTitle>
          <AlertDialogDescription>{props.description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              setOpen(false);
              props.onConfirm();
            }}
          >
            {props.confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
```

(`lucide-react` at the pinned 1.92.0 exports `Webhook`.)

- [ ] **Step 4: Run to verify pass**

Run: `pnpm exec vitest run components/reminders/ReminderWebhookCard.test.tsx`
Expected: PASS (5 tests).

- [ ] **Step 5: Wire it into the detail page**

In `app/(app)/reminders/[id]/page.tsx`:

Add imports:

```ts
import { ReminderWebhookCard } from '@/components/reminders/ReminderWebhookCard';
import { getEnv } from '@/lib/env';
import { formatHouseDay } from '@/lib/format/date';
import { createReminderWebhook, revokeReminderWebhook } from '@/lib/reminders/actions';
import { getReminder, getReminderWebhook } from '@/lib/reminders/queries';
```

(Replace the existing `getReminder` import line; merge `formatHouseDay` into the existing `@/lib/format/date` import.)

After `const houseTimezone = …`, add:

```ts
  const webhook = await getReminderWebhook(r.id);
  const appUrl = getEnv().APP_URL ?? '';
```

After the closing `</div>` of the `mt-6` block that renders `MarkCompleteButton` / `CompleteReminderForm`, add:

```tsx
      <div className="mt-6">
        <ReminderWebhookCard
          reminderId={r.id}
          appUrl={appUrl}
          onCreate={createReminderWebhook}
          onRevoke={revokeReminderWebhook}
          webhook={
            webhook
              ? {
                  createdByName: webhook.createdBy.name ?? webhook.createdBy.email,
                  // Both are instants: render the house day, never formatCalendarDate.
                  createdLabel: formatHouseDay(webhook.createdAt, houseTimezone),
                  lastUsedLabel: webhook.lastUsedAt
                    ? formatHouseDay(webhook.lastUsedAt, houseTimezone)
                    : null,
                }
              : null
          }
        />
      </div>
```

Check how `settings/page.tsx` obtains `env` (it passes `env.APP_URL ?? ''`) and mirror that exactly.

- [ ] **Step 6: Lint, typecheck, unit**

```bash
pnpm typecheck
pnpm exec biome check components/reminders app/\(app\)/reminders
pnpm exec vitest run components/reminders tests/unit/app-auth-gate.test.ts
```

Expected: PASS. `app-auth-gate` must still see `await requireUser()` first in the page: don't insert anything above it.

- [ ] **Step 7: Commit**

```bash
git add components/reminders/ReminderWebhookCard.tsx components/reminders/ReminderWebhookCard.test.tsx "app/(app)/reminders/[id]/page.tsx"
git commit -m "feat(reminders): webhook card on the reminder detail page"
git log --oneline -1
```

---

### Task 10: e2e spec

**Files:**
- Create: `tests/e2e/reminder-webhook.spec.ts`

- [ ] **Step 1: Write the spec**

```ts
// tests/e2e/reminder-webhook.spec.ts
import { expect, test } from '@playwright/test';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { resetAuth, signIn } from './auth';

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

test.beforeEach(async () => {
  await resetAuth();
});

test.afterAll(async () => {
  await prisma.$disconnect();
});

test('a webhook POST completes the reminder', async ({ page, context }) => {
  await context.clearCookies();
  await signIn(page);

  // The signed-in user exists only after signIn. resetAuth() clears users, so
  // after signIn there is exactly one.
  const user = await prisma.user.findFirstOrThrow();
  const cat = await prisma.category.upsert({
    where: { slug: 'e2e-reminder-webhook' },
    create: { slug: 'e2e-reminder-webhook', name: 'E2E Webhook', sortOrder: 990 },
    update: {},
  });
  const item = await prisma.item.create({ data: { name: 'Water main', categoryId: cat.id } });
  const reminder = await prisma.reminder.create({
    data: {
      title: 'Exercise water main valve',
      recurrence: { kind: 'interval', every: 6, unit: 'month' },
      notifyUserIds: [user.id],
      targets: { create: [{ itemId: item.id, nextDueOn: new Date(Date.UTC(2026, 0, 1)) }] },
    },
  });

  await page.goto(`/reminders/${reminder.id}`);
  await page.getByRole('button', { name: 'Enable webhook' }).click();
  const url = await page.getByLabel('Webhook URL').inputValue();
  expect(url).toMatch(/\/api\/reminders\/hooks\/[A-Za-z0-9_-]{32}$/);

  // Post the PATH, resolved against Playwright's baseURL. A local .env APP_URL
  // pointing at another host would otherwise send this off-box.
  const res = await page.request.post(new URL(url, 'http://placeholder').pathname, {
    data: { notes: 'from e2e' },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toMatchObject({ ok: true, completed: 1 });

  await page.reload();
  await expect(page.getByText(/from e2e/)).toBeVisible();
  await expect(page.getByText(/last used/)).toBeVisible();
});
```

(`resetAuth()` truncates every table except migrations, categories and house_profile, so after `signIn` the only user is the signed-in one.)

- [ ] **Step 2: Run it**

```bash
docker compose up -d --wait db meilisearch
pnpm test:e2e:local tests/e2e/reminder-webhook.spec.ts
```

Expected: PASS. A missing-browser error right after a Playwright bump means `pnpm exec playwright install`, not a broken test.

- [ ] **Step 3: Commit**

```bash
git add tests/e2e/reminder-webhook.spec.ts
git commit -m "test(e2e): reminder webhook completes a reminder"
git log --oneline -1
```

---

### Task 11: Docs, full verification, manual check

**Files:**
- Modify: `docs/README.md`

- [ ] **Step 1: Document it**

Add a "Reminder webhooks" section to `docs/README.md` near the other integration/feature docs (search for the calendar feed or inbound email sections and sit beside them):

````markdown
## Reminder webhooks

Any reminder or chore can expose an inbound completion webhook: open the
reminder, **Webhook → Enable webhook**, and copy the URL. It is shown once;
only a hash is stored, so a lost URL means **Regenerate**.

`POST <APP_URL>/api/reminders/hooks/<token>` with an optional JSON body
`{"notes": "…"}` completes every target as of today (house timezone),
attributed to whoever enabled the webhook. A second call on the same house day
is a no-op (`{"alreadyCompleted": true}`). Responses: 200, 400 (bad body),
404 (unknown/revoked token, or its creator no longer owns the reminder),
409 (reminder paused or has no targets).

Home Assistant:

```yaml
# secrets.yaml
house_manager_water_main: https://hm.example/api/reminders/hooks/<token>

# configuration.yaml
rest_command:
  complete_water_main_valve:
    url: !secret house_manager_water_main
    method: POST
    content_type: application/json
    payload: '{"notes": {{ (notes | default("")) | to_json }}}'
```

Call it from the automation's success branch:
`action: rest_command.complete_water_main_valve` with `data: { notes: "Closed in 11s" }`.
````

- [ ] **Step 2: Full local gate**

```bash
pnpm verify
pnpm test:integration
```

Expected: both green. `pnpm verify` includes knip: if it flags an unused export, drop the `export` rather than adding ignores.

- [ ] **Step 3: Manual check in the running app**

```bash
pnpm dev
```

Open a reminder, enable the webhook, and confirm:
- the URL shows once and disappears on reload;
- Regenerate and Revoke dialogs open, confirm, and close;
- `curl -X POST -H 'content-type: application/json' -d '{"notes":"manual"}' <url>` returns 200, and the history shows "Completed via webhook — manual";
- a second curl returns `alreadyCompleted: true`.

Then stop the dev server. Leave `db` and `meilisearch` running: Step 4b's visual harness needs host Postgres (5432) and Meilisearch (7700).

- [ ] **Step 4: Commit**

```bash
git add docs/README.md
git commit -m "docs: reminder webhooks + Home Assistant example"
git log --oneline -1
```

- [ ] **Step 4b: Refresh the reminder-detail visual baselines**

`tests/e2e/_routes.ts` snapshots `reminder-detail`, and the new card (off state) makes that page taller. CI skips the visual suite, so a stale baseline fails nothing. It just rots. Regenerate it **only** through the dockerized harness: macOS-generated baselines diff on every later run.

```bash
pnpm test:visual:update
git status --short tests/e2e/visual.spec.ts-snapshots/
```

Expected: exactly `reminder-detail-desktop-chromium-linux.png` and `reminder-detail-mobile-chromium-linux.png` changed. Open both and check the only difference is the new Webhook card. If any **other** baseline changed, don't commit it: investigate. Then:

```bash
git add tests/e2e/visual.spec.ts-snapshots/reminder-detail-*.png
git commit -m "test(visual): refresh reminder-detail baselines for the webhook card"
git log --oneline -1
```

Infra stays up for Step 5's `pnpm test:local`. Run `docker compose stop db meilisearch` after it.

- [ ] **Step 5: Full pre-merge suite**

```bash
pnpm test:local
```

Expected: unit → integration → e2e → coverage floor all green. Never lower a threshold in `vitest.config.ts` to pass.
