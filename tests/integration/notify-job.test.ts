import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEnv } from '@/lib/env';
import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

const sentPushes: unknown[] = [];
const sentEmails: unknown[] = [];

vi.mock('@/lib/notifications/push', () => ({
  sendPush: vi.fn(async (_sub: unknown, payload: unknown) => {
    sentPushes.push(payload);
    return { ok: true };
  }),
}));

vi.mock('@/lib/notifications/email', () => ({
  sendEmail: vi.fn(async (_to: string, payload: unknown) => {
    sentEmails.push(payload);
    return { ok: true };
  }),
}));

const sentryCaptured: unknown[] = [];
vi.mock('@sentry/node', () => ({
  captureException: vi.fn((e: unknown) => {
    sentryCaptured.push(e);
  }),
}));

vi.mock('@/lib/env', () => ({
  getEnv: vi.fn(() => ({
    APP_URL: 'http://localhost:3000',
  })),
}));

let ctx: IntegrationContext;
let handleNotifyJobs: typeof import('@/worker/jobs/notify').handleNotifyJobs;
let userId: string;
let reminderId: string;
let handleNotify: (
  // biome-ignore lint/suspicious/noExplicitAny: imported via dynamic import in beforeAll
  payload: any,
  deps?: { enqueueLater?: (delay: Date) => Promise<void> },
) => Promise<void>;

beforeAll(async () => {
  ctx = await setupIntegration();
  const mod = await import('@/worker/jobs/notify');
  handleNotify = mod.handleNotify;
  handleNotifyJobs = mod.handleNotifyJobs;
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

beforeEach(async () => {
  sentPushes.length = 0;
  sentEmails.length = 0;
  sentryCaptured.length = 0;
  await ctx.prisma.notificationLog.deleteMany();
  await ctx.prisma.pushSubscription.deleteMany();
  await ctx.prisma.reminder.deleteMany();
  await ctx.prisma.session.deleteMany();
  await ctx.prisma.account.deleteMany();
  await ctx.prisma.user.deleteMany();
  await ctx.prisma.user.create({
    data: { id: 'u1', email: 'u1@example.com', name: 'U1' },
  });
  userId = 'u1';
  const r = await ctx.prisma.reminder.create({
    data: {
      title: 'X',
      recurrence: { kind: 'interval', days: 30 },
      notifyUserIds: [userId],
    },
  });
  reminderId = r.id;
});

/**
 * Makes every notification_logs insert raise, for real, for the duration of
 * `fn` -- independent of which Prisma method does the insert. The database is
 * this file's own, so the trigger can't leak into another suite.
 */
async function withFailingLogInsert(fn: () => Promise<void>): Promise<void> {
  await ctx.prisma.$executeRawUnsafe(
    `CREATE FUNCTION fail_log_insert() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated outage'; END $$ LANGUAGE plpgsql`,
  );
  await ctx.prisma.$executeRawUnsafe(
    'CREATE TRIGGER fail_log_insert BEFORE INSERT ON notification_logs FOR EACH ROW EXECUTE FUNCTION fail_log_insert()',
  );
  try {
    await fn();
  } finally {
    await ctx.prisma.$executeRawUnsafe('DROP TRIGGER fail_log_insert ON notification_logs');
    await ctx.prisma.$executeRawUnsafe('DROP FUNCTION fail_log_insert()');
  }
}

describe('handleNotify', () => {
  it('inserts a NotificationLog with status=sent on push success', async () => {
    await ctx.prisma.pushSubscription.create({
      data: { userId, endpoint: 'e1', p256dh: 'p1', auth: 'a1' },
    });
    await handleNotify({ reminderId, userId, channel: 'push', cycle: 'C1' });
    const log = await ctx.prisma.notificationLog.findFirst({ where: { reminderId, cycle: 'C1' } });
    expect(log?.status).toBe('sent');
    expect(sentPushes).toHaveLength(1);
  });

  it('skips on duplicate cycle (unique-constraint dedupe)', async () => {
    await ctx.prisma.pushSubscription.create({
      data: { userId, endpoint: 'e1', p256dh: 'p1', auth: 'a1' },
    });
    await ctx.prisma.notificationLog.create({
      data: { reminderId, userId, channel: 'push', cycle: 'C1', status: 'sent' },
    });
    await handleNotify({ reminderId, userId, channel: 'push', cycle: 'C1' });
    expect(sentPushes).toHaveLength(0); // no new push was sent
  });

  it('throws when the log insert fails for any reason but a duplicate, so pg-boss retries', async () => {
    // Only a duplicate means "already notified". A bare catch used to read any
    // failure (a dropped connection, a lock timeout) that way too: no retry,
    // no failed job, no trace -- only the next tick's re-enqueue, so a
    // persistent failure went unseen for good.
    await ctx.prisma.pushSubscription.create({
      data: { userId, endpoint: 'e1', p256dh: 'p1', auth: 'a1' },
    });
    await withFailingLogInsert(async () => {
      await expect(
        handleNotify({ reminderId, userId, channel: 'push', cycle: 'C1' }),
      ).rejects.toThrow(/simulated outage/);
    });
    expect(sentPushes).toHaveLength(0);
  });

  // pg-boss records a handler failure and retries it, but reports nothing, so
  // the batch handler has to: warn while retries remain, report the last one.
  it('a failure with retries left is rethrown for pg-boss but not reported', async () => {
    await withFailingLogInsert(async () => {
      await expect(
        handleNotifyJobs(
          [
            {
              data: { reminderId, userId, channel: 'push', cycle: 'C1' },
              retryCount: 0,
              retryLimit: 2,
            },
          ],
          async () => {},
        ),
      ).rejects.toThrow(/simulated outage/);
    });
    expect(sentryCaptured).toHaveLength(0);
  });

  it('a failure on the last attempt is reported, then rethrown', async () => {
    await withFailingLogInsert(async () => {
      await expect(
        handleNotifyJobs(
          [
            {
              data: { reminderId, userId, channel: 'push', cycle: 'C1' },
              retryCount: 2,
              retryLimit: 2,
            },
          ],
          async () => {},
        ),
      ).rejects.toThrow(/simulated outage/);
    });
    expect(sentryCaptured).toHaveLength(1);
    expect(String(sentryCaptured[0])).toMatch(/simulated outage/);
  });

  it('logs status=skipped when no push subscriptions', async () => {
    await handleNotify({ reminderId, userId, channel: 'push', cycle: 'C1' });
    const log = await ctx.prisma.notificationLog.findFirst({ where: { reminderId, cycle: 'C1' } });
    expect(log?.status).toBe('skipped');
    expect(log?.errorReason).toBe('no subscriptions');
  });

  it('logs status=sent on email success', async () => {
    await handleNotify({ reminderId, userId, channel: 'email', cycle: 'C1' });
    const log = await ctx.prisma.notificationLog.findFirst({ where: { reminderId, cycle: 'C1' } });
    expect(log?.status).toBe('sent');
    expect(sentEmails).toHaveLength(1);
  });

  it('composes a reminder email with title, target link, and CTA', async () => {
    // Arrange: seed a category + item + reminder target so the email contains item links.
    const cat = await ctx.prisma.category.create({
      data: { slug: 'appliances', name: 'Appliances' },
    });
    const item = await ctx.prisma.item.create({
      data: { name: 'Furnace Filter', categoryId: cat.id },
    });
    await ctx.prisma.reminderTarget.create({
      data: {
        reminderId,
        itemId: item.id,
        nextDueOn: new Date('2026-06-01T00:00:00Z'),
      },
    });

    // Act
    await handleNotify({ reminderId, userId, channel: 'email', cycle: '2026-06-01' });

    // Assert: payload was captured and contains expected content.
    expect(sentEmails).toHaveLength(1);
    const payload = sentEmails[0] as { subject: string; html: string; text: string };
    expect(payload.subject).toMatch(/^Reminder: /);
    expect(payload.html).toContain('X'); // reminder title seeded in beforeEach
    expect(payload.html).toMatch(new RegExp(`href="http://localhost:3000/items/${item.id}"`));
    expect(payload.html).toContain('View reminder');
    expect(payload.text.length).toBeGreaterThan(0);
  });

  it('hides an item target covered by a same-day system target (Prisma select anchor)', async () => {
    // Guards worker/jobs/notify.ts's `item: { select: { ..., systemId: true } }`.
    // Nothing in the unit-test suite for the email template can see this select
    // — it only sees the shape it's handed. This is the only test that drives
    // the real Prisma query, so it's the only net that catches someone
    // deleting `systemId: true` and silently reintroducing the six-line bug.
    const system = await ctx.prisma.system.create({
      data: { name: 'Upstairs HVAC' },
    });
    const cat = await ctx.prisma.category.create({
      data: { slug: 'hvac', name: 'HVAC' },
    });
    const item = await ctx.prisma.item.create({
      data: { name: 'Upstairs Furnace', categoryId: cat.id, systemId: system.id },
    });
    await ctx.prisma.reminderTarget.create({
      data: { reminderId, systemId: system.id, nextDueOn: new Date('2026-08-01T00:00:00Z') },
    });
    await ctx.prisma.reminderTarget.create({
      data: { reminderId, itemId: item.id, nextDueOn: new Date('2026-08-01T00:00:00Z') },
    });

    await handleNotify({ reminderId, userId, channel: 'email', cycle: '2026-08-01' });

    expect(sentEmails).toHaveLength(1);
    const payload = sentEmails[0] as { html: string };
    expect(payload.html).toContain('Upstairs HVAC');
    expect(payload.html).not.toContain('Upstairs Furnace');
  });

  it('marks the log skipped with reason "APP_URL not configured" when APP_URL is unset', async () => {
    // Arrange: seed a category + item + reminder target (same pattern as content test).
    const cat = await ctx.prisma.category.create({
      data: { slug: 'appliances-skip', name: 'Appliances Skip' },
    });
    const item = await ctx.prisma.item.create({
      data: { name: 'Water Heater', categoryId: cat.id },
    });
    await ctx.prisma.reminderTarget.create({
      data: {
        reminderId,
        itemId: item.id,
        nextDueOn: new Date('2026-06-02T00:00:00Z'),
      },
    });

    // Override getEnv for this one call only: APP_URL is undefined.
    vi.mocked(getEnv).mockReturnValueOnce({
      APP_URL: undefined,
    } as unknown as ReturnType<typeof getEnv>);

    // Act
    await handleNotify({ reminderId, userId, channel: 'email', cycle: '2026-06-02' });

    // Assert: no email sent; log is skipped with the expected reason.
    expect(sentEmails).toHaveLength(0);
    const log = await ctx.prisma.notificationLog.findFirst({
      where: { reminderId, channel: 'email', cycle: '2026-06-02' },
    });
    expect(log?.status).toBe('skipped');
    expect(log?.errorReason).toBe('APP_URL not configured');
  });

  it('does not insert a log when in quiet-hours and re-enqueues via deps.enqueueLater', async () => {
    // Set quiet hours to encompass now
    await ctx.prisma.user.update({
      where: { id: userId },
      data: {
        notificationPrefs: {
          pushEnabled: true,
          emailEnabled: false,
          quietStart: '00:00',
          quietEnd: '23:59',
        },
      },
    });
    let enqueued: Date | null = null;
    await handleNotify(
      { reminderId, userId, channel: 'push', cycle: 'C1' },
      {
        enqueueLater: async (d) => {
          enqueued = d;
        },
      },
    );
    expect(enqueued).not.toBeNull();
    const log = await ctx.prisma.notificationLog.findFirst({ where: { reminderId, cycle: 'C1' } });
    expect(log).toBeNull();
  });
});
