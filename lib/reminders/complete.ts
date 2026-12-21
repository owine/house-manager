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
