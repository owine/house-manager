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

  it('refuses when signed out, leaving the webhook in place', async () => {
    await actions.createReminderWebhook({ reminderId });
    currentUserId = null;
    expect(await actions.revokeReminderWebhook({ reminderId })).toEqual({
      ok: false,
      formError: 'Unauthorized',
    });
    expect(await ctx.prisma.reminderWebhook.count()).toBe(1);
  });

  it('returns field errors for bad input', async () => {
    const res = await actions.revokeReminderWebhook({});
    expect(res.ok).toBe(false);
    expect(!res.ok && res.fieldErrors?.reminderId).toBeTruthy();
  });
});

describe('getReminderWebhook', () => {
  it('returns metadata without the hash, or null', async () => {
    expect(await queries.getReminderWebhook(reminderId)).toBeNull();
    await actions.createReminderWebhook({ reminderId });
    const w = await queries.getReminderWebhook(reminderId);
    expect(w).toMatchObject({ lastUsedAt: null, createdById: 'u1', createdBy: { name: 'U1' } });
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
