// Shared completion logic for the completeReminder server action and the
// inbound webhook route. Deliberately NOT 'use server': with the directive
// every export here would become a client-callable server action.

import { createId } from '@paralleldrive/cuid2';
import { revalidatePath } from 'next/cache';
import type { z } from 'zod';
import type { TransactionClient } from '@/lib/db';
import { toDecimal } from '@/lib/decimal';
import { type CalendarDate, startOfDayUtc } from '@/lib/time/tz';
import type { completeReminderSchema } from './schema';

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
export function webhookCompletionNotes(notes: string | null | undefined): string {
  const trimmed = notes?.trim();
  return trimmed ? `${WEBHOOK_NOTES_PREFIX} — ${trimmed}` : WEBHOOK_NOTES_PREFIX;
}

// Not exported: only this module uses them, and knip flags unused exports.
type CompletableTarget = {
  id: string;
  itemId: string | null;
  systemId: string | null;
  partId: string | null;
};

type CompletionServiceRecord = NonNullable<z.infer<typeof completeReminderSchema>['serviceRecord']>;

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
      // Mirror the target's parent (item, system or part) onto a fresh
      // ServiceRecord + ServiceRecordTarget so the multi-target shape
      // stays consistent post-Task-2. All three columns must be carried:
      // service_record_targets_parent_xor requires exactly one non-NULL, so
      // dropping partId makes the row all-NULL and throws inside the
      // transaction on the "complete the filter reminder, log the swap" path.
      const sr = await tx.serviceRecord.create({
        data: {
          // A calendar date, like every other performedOn. Written as an instant
          // it filed an evening completion under TOMORROW -- and, because
          // /service filters `performedOn: { lte: <UTC midnight> }`, silently
          // excluded the record from a date range that should contain it.
          performedOn: today,
          summary: serviceRecord.summary,
          notes: serviceRecord.notes || null,
          cost: toDecimal(serviceRecord.cost),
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
