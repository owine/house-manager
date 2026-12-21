# Reminder webhooks (inbound completion)

**Date:** 2026-12-21
**Status:** Implemented (#879). Amended: header form added (see below).

> **Amendment (2026-12-21):** the token may also be sent as
> `Authorization: Bearer <token>` to `POST /api/reminders/hooks`, which shares
> one handler (`lib/reminders/webhook-handler.ts`) with the path form. Reason:
> Home Assistant logs the full URL of a failed `rest_command` call, so a path
> token lands in HA's log. A missing or malformed header is 401 with
> `WWW-Authenticate: Bearer`; an unknown token stays 404, as in the path form.
> The card's HA snippet now uses the header form.

## Problem

Some reminders are carried out by automation, not by hand. The motivating case
is a "exercise the water-main shutoff valve" reminder: Home Assistant runs the
valve test and knows when it passes, but House Manager only learns of it when
someone opens the app and clicks Complete. We want Home Assistant (or any
automation) to mark a reminder or chore complete by calling a webhook.

## Scope

In:

- An optional, per-reminder inbound webhook that completes the reminder.
  Works for both `ReminderKind`s (reminders and chores).
- POST only, success only. The caller invokes it when the task passed.
- Enable / regenerate / revoke from the reminder detail page.

Out (deliberately, YAGNI):

- A status `GET` (is it due? next due date?). HA decides when to run the test
  on its own schedule or manually.
- Recording failed attempts. A failure simply leaves the reminder due/overdue
  and the normal notifications and digests keep nagging.
- Per-target completion. The webhook completes every target.
- Auto-creating a service record. HA has no summary/vendor/cost to give.
- A general per-user API token.
- Folding `chore-auto-complete-tick` into the shared helper (it anchors
  `completedOn` at end-of-due-day, not `now`; separate change).

## Decisions

| Question | Decision |
|---|---|
| Credential scope | One token per reminder. A leak exposes that reminder only. |
| Credential location | In the URL path: `POST /api/reminders/hooks/<token>`. Matches the existing `calendar/[token]` convention. Path-token scrubbing in `lib/log-scrub.ts` is extended to cover it. |
| Storage | `sha256(token)` hex only; the plaintext is shown once at creation/regeneration. The token is a write capability, unlike the read-only plaintext `icsToken`. |
| Attribution | The user who enabled the webhook (`createdById`). Completion notes read `Completed via webhook`. No new sentinel user. |
| Validity | The token works only while `createdById` is still in the reminder's `notifyUserIds`, the same predicate as `ownedReminderWhere`. |
| Duplicate hits | Idempotent per house day: a target already completed today (house tz) is skipped. |

## Data model

```prisma
model ReminderWebhook {
  id          String    @id @default(cuid())
  reminderId  String    @unique
  tokenHash   String    @unique
  createdById String
  createdAt   DateTime  @default(now())
  lastUsedAt  DateTime?

  reminder    Reminder  @relation(fields: [reminderId], references: [id], onDelete: Cascade)
  createdBy   User      @relation(fields: [createdById], references: [id], onDelete: Cascade)

  @@map("reminder_webhooks")
}
```

- `Reminder.webhook ReminderWebhook?` and `User.reminderWebhooks ReminderWebhook[]`
  back-relations.
- `lastUsedAt` is an instant, not a calendar date, so it does not join
  `CALENDAR_DATE_FIELDS` or the `CalendarDate` branding map.
- Token: `randomBytes(24).toString('base64url')` (192 bits, same generator as
  `icsToken`). A unique-index lookup on a sha256 of a high-entropy token needs
  no salt/KDF and leaks nothing useful through timing.
- Migration is additive; eyeball the generated SQL for unrelated DROPs of the
  manual XOR checks / `NULLS NOT DISTINCT` indexes / IVFFlat index per CLAUDE.md.

## Shared completion helper

`lib/reminders/complete.ts` exports a transaction-scoped helper extracted from
`completeReminder` (`lib/reminders/actions.ts`):

```ts
completeTargets(tx: TransactionClient, args: {
  reminderId: string;
  targets: { id; itemId; systemId; partId }[];
  userId: string;
  now: Date;            // instant  -> completedOn, lastCompletedOn
  today: CalendarDate;  // house day -> performedOn
  nextDueOn: CalendarDate;
  notes: string | null;
  serviceRecord?: { summary; notes?; cost?; vendorId? }; // only when autoCreateServiceRecord
}): Promise<{ serviceRecordIds: string[] }>
```

`completeReminder` keeps its auth, ownership, parse, `today`/`nextDueOn`
computation and post-commit side effects; only the per-target loop moves. Its
observable behavior must not change. `TransactionClient` comes from
`lib/db.ts` (`Prisma.TransactionClient` does not typecheck here).

`revalidateReminderPaths` (currently a private sync function in
`lib/reminders/actions.ts`) moves into `complete.ts` too, exported from there.
It cannot simply be exported from `actions.ts`: that module is `'use server'`,
which only allows async exports, and an async export would turn it into a
publicly callable action that revalidates arbitrary paths. While moving it, add
`revalidatePath('/chores')`. Chores share `/reminders/[id]` but have their own
list page, which no reminder completion revalidates today.

**`complete.ts` must NOT carry `'use server'`.** It is a plain server-side
module imported by the action and the route; with the directive, every export
(`completeTargets` included) would become a client-callable server action.

## Endpoint: `app/api/reminders/hooks/[token]/route.ts`

Public route (no session), gated by the token.

1. `sha256(token)` → `reminderWebhook.findUnique({ where: { tokenHash } })`
   including the reminder (`active`, `notifyUserIds`, `recurrence`, targets with
   `lastCompletedOn`). No row → **404** `Not found`.
2. `createdById` not in `reminder.notifyUserIds` → **404** (indistinguishable
   from an unknown token).
3. Reminder inactive, or zero targets → **409** `{ ok: false, error }`.
4. Body: optional. If present it must be JSON matching a strict
   `reminderWebhookBodySchema = z.object({ notes: z.string().max(2000).nullish() }).strict()`
   (`null` is treated as no notes: HA's `default("")` does not replace None, so an
   unavailable sensor would otherwise 400 and lose the completion).
   Malformed JSON or schema failure → **400** `{ ok: false, error, formErrors, fieldErrors }`;
   every 400 carries all four keys (malformed JSON gives `formErrors: ['Invalid JSON']`, `fieldErrors: {}`).
   Empty body is accepted. Bodies over 16 KiB (checked via `content-length` and
   again on the read text, after the 404/409 checks) → **413**
   `{ ok: false, error: 'Payload too large' }`.
5. Compute `tz = getHouseTimezone()`, `today = startOfDayUtc(now, tz)`,
   `nextDueOn = computeNextDueOn(recurrence, today)`.
6. Skip targets where `lastCompletedOn` is set and
   `startOfDayUtc(lastCompletedOn, tz).getTime() === today.getTime()`
   (`lastCompletedOn` is an instant, so it goes through the tz; never compare
   `nextDueOn`; compare with `getTime()`, since these are two Date objects). This lives in
   a small pure exported function in `lib/reminders/complete.ts` (never in
   `route.ts`: Next's route type validation rejects any export other than HTTP
   method handlers and route config, and that fails only at `next build`), so it can
   be unit-tested. If every target is
   skipped → **200** `{ ok: true, alreadyCompleted: true, nextDueOn }`, where
   `nextDueOn` is the **stored** earliest target `nextDueOn` (what is actually
   scheduled), and nothing is written (not even `lastUsedAt`).
7. Otherwise, in one transaction: `completeTargets(...)` for the remaining
   targets with `userId = createdById` and notes `Completed via webhook`, or
   `Completed via webhook — <notes>` when `notes.trim()` is non-empty (empty or
   whitespace-only notes add nothing, because the HA template always sends the key),
   then `reminderWebhook.update({ lastUsedAt: now })`.
   → **200** `{ ok: true, completed: <n>, nextDueOn }` (the freshly computed
   value just written).
8. Post-commit: `enqueueSearchIndex('reminder', id, 'upsert')` (non-fatal, as
   everywhere) and `revalidateReminderPaths(...)` from `complete.ts`.

**Concurrency (accepted):** two truly simultaneous hits can both pass the
same-day check and double-complete. HA's `rest_command` does not retry and the
trigger is a single automation, so this is accepted rather than guarded. If it
ever matters, the auto-complete tick's CAS pattern (`updateMany` where
`lastCompletedOn` is unchanged) is the fix.

`nextDueOn` in responses is serialized as `YYYY-MM-DD` (it is a calendar date), or `null`
for one-time reminders (the FAR_FUTURE sentinel is never exposed), in both the completed and
the alreadyCompleted responses.

Methods other than POST → Next's default 405.

Logging: `info` on success (reminderId, completed count), `warn` on 404/409/400
with no token in the payload. No `error`-level lines: none of these are
something to investigate.

## Server actions and UI

In `lib/reminders/actions.ts`, standard skeleton (`input: unknown`,
`ActionResult`, never throw, `ownedReminderWhere` gate):

- `createReminderWebhook({ reminderId })` → upsert by `reminderId` with a fresh
  token hash and `createdById = session user`, `lastUsedAt = null`. Returns
  `{ token }`. Regenerate is the same call; the old hash is overwritten so the
  old URL stops working immediately.
- `revokeReminderWebhook({ reminderId })` → delete if present.

`lib/reminders/queries.ts` adds the webhook's `createdAt` / `lastUsedAt` /
creator name to the detail query. Never the hash.

UI on `app/(app)/reminders/[id]/page.tsx`: a "Webhook" card (shadcn
primitives, `'use client'` child, actions injected as props by the server
page):

- **Off:** short explanation + "Enable webhook" button.
- **On:** "Enabled by <name> · created <date> · last used <instant or never>",
  Regenerate (confirm) and Revoke (confirm) buttons.
- **Just generated** (client state only, lost on navigation): the full URL
  built from `appUrl={env.APP_URL ?? ''}` (optional env; falls back to a
  relative URL, as `CalendarPanel` on `settings/page.tsx` does), a copy button, a "shown once" warning, and a
  ready-to-paste Home Assistant snippet:

  ```yaml
  # configuration.yaml
  rest_command:
    complete_water_main_valve:
      url: !secret hm_water_main_webhook
      method: POST
      content_type: application/json
      payload: '{"notes": {{ (notes | default("")) | to_json }}}'
  ```

  `to_json` matters: a bare `"{{ notes }}"` produces invalid JSON (→ 400) as
  soon as a note contains a `"`.

  Called from an automation as `action: rest_command.complete_water_main_valve`
  with `data: { notes: "Closed in 11s" }`.

## Security and plumbing

- `lib/log-scrub.ts`: extend the path-token pattern to
  `/(\/api\/(?:calendar|inbound-email|reminders\/hooks)\/)[^\s/?#"']+/g`.
  This feeds both the Pino formatter and the Sentry event scrubber; add cases
  to `lib/log-scrub.test.ts` and `lib/observability/sentry-options.test.ts`
  (`request_path` and `transaction`).
- No CSP/header interaction: the response is JSON.
- No page is added outside `app/(app)/`, so `app-auth-gate.test.ts` is
  unaffected; it does not enumerate API routes.
- Brute force is infeasible at 192 bits; no rate limiting.

## Testing

Unit:

- `reminderWebhookBodySchema`: empty, notes, oversize, unknown key.
- Same-day skip predicate, including an evening-Chicago `lastCompletedOn`
  (e.g. `2026-07-15T01:30:00Z` is Jul 14 in Chicago) to pin the
  instant-through-tz direction.
- Log-scrub and Sentry-scrub patterns for `/api/reminders/hooks/<token>`.

Integration (Testcontainers, real Postgres). Import the route handler directly
and mock `getEnv`, following `tests/integration/ical-feed.test.ts`:

- Happy path: completion rows attributed to the creator, notes set,
  `nextDueOn` advanced, `lastUsedAt` set.
- Notes appended to the fixed prefix; `{"notes": ""}` / whitespace yields the
  bare prefix.
- A chore completion revalidates `/chores`.
- Unknown token → 404; creator removed from `notifyUserIds` → 404.
- Inactive reminder → 409; no targets (chore) → 409.
- Second call same house day → `alreadyCompleted`, no new rows.
- Regenerate: old token 404, new token works. Revoke: token 404.
- Deleting the reminder cascades the webhook row.
- `completeReminder` regression: existing tests pass unchanged after the
  helper extraction, incl. the `autoCreateServiceRecord` + part-target path.

e2e (full suite, not `@critical`): enable the webhook on a reminder, read the
shown URL, `request.post` it, reload, see the completion in history.

## Files touched (expected)

- `prisma/schema.prisma`, new migration
- `lib/reminders/complete.ts` (new), `lib/reminders/actions.ts`,
  `lib/reminders/schema.ts`, `lib/reminders/queries.ts`
- `app/api/reminders/hooks/[token]/route.ts` (new)
- `app/(app)/reminders/[id]/page.tsx` + a webhook card component
- `lib/log-scrub.ts` + tests, `lib/observability/sentry-options.test.ts`
- `docs/README.md`: a short "Reminder webhooks" section with the HA example
