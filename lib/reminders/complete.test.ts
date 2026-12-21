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
  it('treats null notes as none', () => {
    expect(webhookCompletionNotes(null)).toBe('Completed via webhook');
  });
  it('treats empty and whitespace-only notes as none', () => {
    expect(webhookCompletionNotes('')).toBe('Completed via webhook');
    expect(webhookCompletionNotes('   ')).toBe('Completed via webhook');
  });
  it('appends trimmed notes after an em dash', () => {
    expect(webhookCompletionNotes('  Closed in 11s ')).toBe(
      'Completed via webhook — Closed in 11s',
    );
  });
});
