import * as Sentry from '@sentry/node';
import { prisma } from '@/lib/db';
import { reminderEmail } from '@/lib/email/templates/reminder';
import { getEnv } from '@/lib/env';
import { getHouseTimezone } from '@/lib/house-profile/queries';
import { getLogger } from '@/lib/logger';
import { sendEmail } from '@/lib/notifications/email';
import { readNotificationPrefs } from '@/lib/notifications/prefs';
import { sendPush } from '@/lib/notifications/push';
import { isInQuietWindow, nextNonQuietTime } from '@/lib/notifications/quiet-hours';

const log = getLogger('worker.notify');

export type NotifyJob = {
  reminderId: string;
  userId: string;
  channel: 'push' | 'email';
  cycle: string;
};

/**
 * The pg-boss handler (worker/index.ts registers it with `includeMetadata`).
 *
 * pg-boss records a handler failure and retries it, but reports nothing: its
 * 'error' event covers fetch/heartbeat/shutdown, not handlers. So a failure
 * that outlives its retries would leave no signal anywhere. warn while
 * retries remain; report the last one. Without metadata, assume last. Same
 * shape as handleClassifyIncomingEmail.
 */
export async function handleNotifyJobs(
  jobs: {
    data: NotifyJob;
    retryCount?: number;
    retryLimit?: number;
  }[],
  enqueueLater: (data: NotifyJob, when: Date) => Promise<void>,
): Promise<void> {
  for (const job of jobs) {
    try {
      await handleNotify(job.data, { enqueueLater: (when) => enqueueLater(job.data, when) });
    } catch (err) {
      const { retryCount, retryLimit } = job;
      const last = retryCount === undefined || retryLimit === undefined || retryCount >= retryLimit;
      if (last) {
        Sentry.captureException(err);
        log.error(
          { err, ...job.data, retryCount, retryLimit },
          'notify: failed on its last attempt',
        );
      } else {
        log.warn(
          { err, ...job.data, retryCount, retryLimit },
          'notify: failed; pg-boss will retry',
        );
      }
      throw err;
    }
  }
}

export async function handleNotify(
  payload: NotifyJob,
  deps?: {
    enqueueLater?: (delay: Date) => Promise<void>;
  },
): Promise<void> {
  const reminder = await prisma.reminder.findUnique({
    where: { id: payload.reminderId },
    select: {
      id: true,
      title: true,
      description: true,
      active: true,
      targets: {
        orderBy: { id: 'asc' },
        select: {
          nextDueOn: true,
          item: { select: { id: true, name: true, systemId: true } },
          system: { select: { id: true, name: true } },
          part: { select: { id: true, name: true } },
        },
      },
    },
  });
  if (!reminder?.active) return;

  const user = await prisma.user.findUnique({
    where: { id: payload.userId },
    select: { id: true, email: true, notificationPrefs: true },
  });
  if (!user) return;

  const prefs = readNotificationPrefs(user.notificationPrefs);
  const tz = await getHouseTimezone();
  const now = new Date();

  if (isInQuietWindow(now, prefs, tz)) {
    if (deps?.enqueueLater) await deps.enqueueLater(nextNonQuietTime(now, prefs, tz));
    return;
  }

  // Claim the cycle before sending: the unique key on (reminderId, userId,
  // channel, cycle) is the dedupe. skipDuplicates is ON CONFLICT DO NOTHING,
  // so a duplicate returns no row instead of raising -- Postgres logs every
  // raised unique violation as an ERROR, handled or not -- and any other
  // failure propagates: pg-boss retries it and keeps the failed job, where a
  // bare catch used to make it vanish. (With no row written, the next tick
  // re-enqueues it either way.)
  const [log] = await prisma.notificationLog.createManyAndReturn({
    data: [{ ...payload, status: 'queued' }],
    skipDuplicates: true,
    select: { id: true },
  });
  if (!log) return; // already notified for this cycle
  const logId = log.id;

  const env = getEnv();
  const url = `${env.APP_URL ?? ''}/reminders/${reminder.id}`;

  if (payload.channel === 'push') {
    const subs = await prisma.pushSubscription.findMany({
      where: { userId: payload.userId },
    });
    if (subs.length === 0) {
      await prisma.notificationLog.update({
        where: { id: logId },
        data: { status: 'skipped', errorReason: 'no subscriptions' },
      });
      return;
    }
    let anyOk = false;
    for (const sub of subs) {
      const r = await sendPush(sub, {
        title: reminder.title,
        body: reminder.description?.slice(0, 200) ?? 'Due soon',
        url,
      });
      if (r.ok) {
        anyOk = true;
        await prisma.pushSubscription.update({
          where: { id: sub.id },
          data: { lastUsedAt: new Date() },
        });
      } else if (r.reason === 'subscription-gone') {
        await prisma.pushSubscription.delete({ where: { id: sub.id } });
      }
    }
    await prisma.notificationLog.update({
      where: { id: logId },
      data: { status: anyOk ? 'sent' : 'skipped' },
    });
    return;
  }

  // email
  if (!user.email) {
    await prisma.notificationLog.update({
      where: { id: logId },
      data: { status: 'skipped', errorReason: 'no email' },
    });
    return;
  }
  if (!env.APP_URL) {
    // Every meaningful link in this email is absolute and needs APP_URL.
    // A reminder email with broken links is worse than a logged skip —
    // self-hosters can see exactly what to configure.
    console.warn(`notify: APP_URL not configured; skipping email for reminder ${reminder.id}`);
    await prisma.notificationLog.update({
      where: { id: logId },
      data: { status: 'skipped', errorReason: 'APP_URL not configured' },
    });
    return;
  }
  const { subject, html, text } = reminderEmail({
    reminderId: reminder.id,
    title: reminder.title,
    description: reminder.description,
    appUrl: env.APP_URL,
    targets: reminder.targets.map((t) => ({
      nextDueOn: t.nextDueOn,
      item: t.item ?? undefined,
      system: t.system ?? undefined,
      part: t.part ?? undefined,
    })),
  });
  const r = await sendEmail(user.email, { subject, text, html });
  await prisma.notificationLog.update({
    where: { id: logId },
    data: r.ok ? { status: 'sent' } : { status: 'failed', errorReason: r.reason },
  });
}
