// lib/reminders/webhook-handler.ts
//
// The public, token-scoped completion webhook. The token IS the credential
// (only its sha256 is stored). Like calendar/[token], an unknown token and a
// token whose creator lost access give the same 404. No 'use server': this is
// called from route handlers, never from the client.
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
import { computeNextDueOn, isSentinelDate } from '@/lib/reminders/recurrence';
import { parseRecurrence, reminderWebhookBodySchema } from '@/lib/reminders/schema';
import { hashWebhookToken } from '@/lib/reminders/webhook-token';
import { enqueueSearchIndex } from '@/lib/search/client';
import { startOfDayUtc } from '@/lib/time/tz';

const log = getLogger('reminder-webhook');

const MAX_BODY_BYTES = 16 * 1024;

const tooLarge = (reminderId: string) => {
  log.warn({ reminderId }, 'reminder-webhook: payload too large');
  return NextResponse.json({ ok: false, error: 'Payload too large' }, { status: 413 });
};

/** A calendar date as YYYY-MM-DD, read in UTC (never through a tz). */
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** One-time reminders carry the FAR_FUTURE sentinel: report no next due date. */
const dueOrNull = (d: Date) => (isSentinelDate(d) ? null : isoDay(d));

/**
 * Complete a reminder for the webhook whose token is `token`. Shared by both
 * routes: `hooks/[token]` (token in the path) and `hooks` (token in an
 * `Authorization: Bearer` header). Each route only extracts the token.
 */
export async function handleReminderWebhook(req: Request, token: string): Promise<NextResponse> {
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

  if (!hook?.reminder.notifyUserIds.includes(hook.createdById)) {
    log.warn(
      { found: Boolean(hook), reminderId: hook?.reminder.id },
      'reminder-webhook: unknown token or creator lost access',
    );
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

  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return tooLarge(reminder.id);

  let body: unknown = {};
  const raw = await req.text();
  if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) return tooLarge(reminder.id);
  if (raw.trim() !== '') {
    try {
      body = JSON.parse(raw);
    } catch {
      log.warn({ reminderId: reminder.id }, 'reminder-webhook: invalid JSON');
      return NextResponse.json(
        { ok: false, error: 'Invalid JSON', formErrors: ['Invalid JSON'], fieldErrors: {} },
        { status: 400 },
      );
    }
  }
  const parsed = reminderWebhookBodySchema.safeParse(body);
  if (!parsed.success) {
    log.warn({ reminderId: reminder.id }, 'reminder-webhook: invalid body');
    const { formErrors, fieldErrors } = parsed.error.flatten();
    return NextResponse.json(
      { ok: false, error: 'Invalid body', formErrors, fieldErrors },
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
      nextDueOn: dueOrNull(reminder.targets[0].nextDueOn),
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
  return NextResponse.json({
    ok: true,
    completed: pending.length,
    nextDueOn: dueOrNull(nextDueOn),
  });
}
