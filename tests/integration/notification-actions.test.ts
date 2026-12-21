import { randomBytes } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultNotificationPrefs } from '@/lib/notifications/prefs';
import { signInAs } from './ai/_mock-auth';
import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

// Action-level coverage for lib/notifications/actions.ts: prefs, push
// subscriptions and the .ics token. Endpoint allow-listing itself is unit
// tested beside lib/notifications/push-endpoint.ts.

// Per-file by design: see the header of ./ai/_mock-auth.ts.
vi.mock('@/lib/auth', async () => {
  const { currentUserId } = await import('./ai/_mock-auth');
  return {
    auth: vi.fn(async () => {
      const id = currentUserId();
      return id ? { user: { id } } : null;
    }),
  };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

let ctx: IntegrationContext;
let actions: typeof import('@/lib/notifications/actions');

const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc123';
const key = (bytes: number) => randomBytes(bytes).toString('base64url');
const sub = (overrides: Record<string, unknown> = {}) => ({
  endpoint: ENDPOINT,
  p256dh: key(65),
  auth: key(16),
  userAgent: 'Mozilla/5.0',
  ...overrides,
});

beforeAll(async () => {
  ctx = await setupIntegration();
  actions = await import('@/lib/notifications/actions');
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

beforeEach(async () => {
  signInAs('u1');
  vi.mocked(revalidatePath).mockClear();
  await ctx.prisma.pushSubscription.deleteMany();
  await ctx.prisma.session.deleteMany();
  await ctx.prisma.account.deleteMany();
  await ctx.prisma.user.deleteMany();
  await ctx.prisma.user.createMany({
    data: [
      { id: 'u1', email: 'u1@example.com', name: 'U1', icsToken: 'old-token' },
      { id: 'u2', email: 'u2@example.com', name: 'U2' },
    ],
  });
});

describe('unauthenticated calls', () => {
  it('every action returns Unauthorized and writes nothing', async () => {
    signInAs(null);
    const unauthorized = { ok: false, formError: 'Unauthorized' };
    expect(await actions.saveNotificationPrefs({ emailEnabled: true })).toEqual(unauthorized);
    expect(await actions.subscribePush(sub())).toEqual(unauthorized);
    expect(await actions.unsubscribePush('any')).toEqual(unauthorized);
    expect(await actions.regenerateIcsToken()).toEqual(unauthorized);

    expect(await ctx.prisma.pushSubscription.count()).toBe(0);
    const u1 = await ctx.prisma.user.findUniqueOrThrow({ where: { id: 'u1' } });
    expect(u1.notificationPrefs).toBeNull();
    expect(u1.icsToken).toBe('old-token');
  });
});

describe('saveNotificationPrefs', () => {
  it('stores the parsed prefs, defaults filled in, on the caller only', async () => {
    const r = await actions.saveNotificationPrefs({
      emailEnabled: true,
      quietStart: '22:00',
      quietEnd: '07:00',
    });
    expect(r).toEqual({ ok: true, data: undefined });
    const u1 = await ctx.prisma.user.findUniqueOrThrow({ where: { id: 'u1' } });
    expect(u1.notificationPrefs).toEqual({
      ...defaultNotificationPrefs,
      emailEnabled: true,
      quietStart: '22:00',
      quietEnd: '07:00',
    });
    const u2 = await ctx.prisma.user.findUniqueOrThrow({ where: { id: 'u2' } });
    expect(u2.notificationPrefs).toBeNull();
    expect(revalidatePath).toHaveBeenCalledWith('/settings');
  });

  it('returns field errors for an out-of-range hour and a malformed time', async () => {
    const r = await actions.saveNotificationPrefs({ overdueDigestHour: 24, quietStart: '25:00' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.fieldErrors?.overdueDigestHour).toBeDefined();
    expect(r.fieldErrors?.quietStart).toBeDefined();
    const u1 = await ctx.prisma.user.findUniqueOrThrow({ where: { id: 'u1' } });
    expect(u1.notificationPrefs).toBeNull();
  });
});

describe('subscribePush', () => {
  it('creates a subscription for the caller', async () => {
    const input = sub();
    const r = await actions.subscribePush(input);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const row = await ctx.prisma.pushSubscription.findUniqueOrThrow({ where: { id: r.data.id } });
    expect(row).toMatchObject({
      userId: 'u1',
      endpoint: ENDPOINT,
      p256dh: input.p256dh,
      auth: input.auth,
      userAgent: 'Mozilla/5.0',
    });
    expect(revalidatePath).toHaveBeenCalledWith('/settings');
  });

  it('upserts by endpoint: a re-subscribe rewrites keys and owner on the same row', async () => {
    signInAs('u2');
    const first = await actions.subscribePush(sub());
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    signInAs('u1');
    const again = sub({ userAgent: undefined });
    const second = await actions.subscribePush(again);
    expect(second).toEqual({ ok: true, data: { id: first.data.id } });

    expect(await ctx.prisma.pushSubscription.count()).toBe(1);
    const row = await ctx.prisma.pushSubscription.findUniqueOrThrow({
      where: { id: first.data.id },
    });
    expect(row).toMatchObject({
      userId: 'u1',
      p256dh: again.p256dh,
      auth: again.auth,
      userAgent: null,
    });
  });

  it('names the push service when the endpoint is not an allowed one', async () => {
    const r = await actions.subscribePush(sub({ endpoint: 'https://evil.example/push' }));
    expect(r).toEqual({
      ok: false,
      formError: 'This browser uses a push service we do not support.',
    });
    expect(await ctx.prisma.pushSubscription.count()).toBe(0);
  });

  it('gives a generic error when only the keys are malformed', async () => {
    const r = await actions.subscribePush(sub({ p256dh: key(10) }));
    expect(r).toEqual({ ok: false, formError: 'Invalid subscription payload' });
    expect(await ctx.prisma.pushSubscription.count()).toBe(0);
  });
});

describe('unsubscribePush', () => {
  it("deletes the caller's own subscription", async () => {
    const own = await ctx.prisma.pushSubscription.create({
      data: { userId: 'u1', endpoint: ENDPOINT, p256dh: key(65), auth: key(16) },
    });
    expect(await actions.unsubscribePush(own.id)).toEqual({ ok: true, data: undefined });
    expect(await ctx.prisma.pushSubscription.count()).toBe(0);
    expect(revalidatePath).toHaveBeenCalledWith('/settings');
  });

  it("leaves another user's subscription alone, and says ok either way", async () => {
    const theirs = await ctx.prisma.pushSubscription.create({
      data: { userId: 'u2', endpoint: ENDPOINT, p256dh: key(65), auth: key(16) },
    });
    // Same result as a real delete, so ids can't be probed for existence.
    expect(await actions.unsubscribePush(theirs.id)).toEqual({ ok: true, data: undefined });
    expect(await ctx.prisma.pushSubscription.count()).toBe(1);
  });
});

describe('regenerateIcsToken', () => {
  it("replaces the caller's token with a fresh 24-byte base64url one", async () => {
    const r = await actions.regenerateIcsToken();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const u1 = await ctx.prisma.user.findUniqueOrThrow({ where: { id: 'u1' } });
    expect(u1.icsToken).toBe(r.data.token);
    expect((await ctx.prisma.user.findUniqueOrThrow({ where: { id: 'u2' } })).icsToken).toBeNull();

    const again = await actions.regenerateIcsToken();
    expect(again.ok && again.data.token).not.toBe(r.data.token);
  });
});
