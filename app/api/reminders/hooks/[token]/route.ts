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
