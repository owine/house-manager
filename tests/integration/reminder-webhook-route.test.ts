// tests/integration/reminder-webhook-route.test.ts
import type { JsonObject } from '@zenstackhq/orm';
import { revalidatePath } from 'next/cache';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateWebhookToken, hashWebhookToken } from '@/lib/reminders/webhook-token';
import { enqueueSearchIndex } from '@/lib/search/client';
import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/search/client', () => ({ enqueueSearchIndex: vi.fn(async () => {}) }));
vi.mock('@/lib/embedding/enqueue', () => ({ enqueueEmbed: vi.fn(async () => {}) }));

let ctx: IntegrationContext;
let POST: typeof import('@/app/api/reminders/hooks/[token]/route').POST;
let POST_BEARER: typeof import('@/app/api/reminders/hooks/route').POST;
let itemId: string;

// 20:00 CDT Tue Jul 14 2026 (already Jul 15 in UTC).
const EVENING_IN_CHICAGO = new Date('2026-07-15T01:00:00Z');
const JUL_14 = new Date(Date.UTC(2026, 6, 14));

beforeAll(async () => {
  ctx = await setupIntegration();
  POST = (await import('@/app/api/reminders/hooks/[token]/route')).POST;
  POST_BEARER = (await import('@/app/api/reminders/hooks/route')).POST;
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EVENING_IN_CHICAGO);
  vi.mocked(revalidatePath).mockClear();

  await ctx.prisma.reminderCompletion.deleteMany();
  await ctx.prisma.reminder.deleteMany();
  await ctx.prisma.item.deleteMany();
  await ctx.prisma.user.deleteMany();
  await ctx.prisma.houseProfile.deleteMany();
  await ctx.prisma.houseProfile.create({ data: { timezone: 'America/Chicago' } });
  await ctx.prisma.user.create({ data: { id: 'u1', email: 'u1@example.com', name: 'U1' } });
  const cat = await ctx.prisma.category.upsert({
    where: { slug: 'reminder-webhook-route' },
    create: { slug: 'reminder-webhook-route', name: 'RWR', sortOrder: 97 },
    update: {},
  });
  itemId = (await ctx.prisma.item.create({ data: { name: 'Water main', categoryId: cat.id } })).id;
});

afterEach(() => {
  vi.useRealTimers();
});

async function seed(
  opts: {
    kind?: 'REMINDER' | 'CHORE';
    active?: boolean;
    targets?: boolean;
    recurrence?: JsonObject;
  } = {},
) {
  const token = generateWebhookToken();
  const r = await ctx.prisma.reminder.create({
    data: {
      title: 'Exercise water main valve',
      kind: opts.kind ?? 'REMINDER',
      active: opts.active ?? true,
      recurrence: opts.recurrence ?? { kind: 'interval', every: 30, unit: 'day' },
      notifyUserIds: ['u1'],
      ...(opts.targets === false ? {} : { targets: { create: [{ itemId, nextDueOn: JUL_14 }] } }),
      webhook: { create: { tokenHash: hashWebhookToken(token), createdById: 'u1' } },
    },
  });
  return { token, reminderId: r.id };
}

function call(token: string, body?: string) {
  return POST(
    new Request(`http://test/api/reminders/hooks/${token}`, {
      method: 'POST',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body,
    }),
    { params: Promise.resolve({ token }) },
  );
}

describe('POST /api/reminders/hooks/[token]', () => {
  it('completes every target, attributed to the creator, from the house day', async () => {
    const { token, reminderId } = await seed();
    const res = await call(token);
    expect(res.status).toBe(200);
    // House day is Jul 14 (evening Chicago), +30 days = Aug 13.
    expect(await res.json()).toEqual({ ok: true, completed: 1, nextDueOn: '2026-08-13' });

    const completions = await ctx.prisma.reminderCompletion.findMany({ where: { reminderId } });
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({
      completedById: 'u1',
      notes: 'Completed via webhook',
    });
    expect(completions[0].completedOn.getTime()).toBe(EVENING_IN_CHICAGO.getTime());

    const hook = await ctx.prisma.reminderWebhook.findUniqueOrThrow({ where: { reminderId } });
    expect(hook.lastUsedAt?.getTime()).toBe(EVENING_IN_CHICAGO.getTime());

    const target = await ctx.prisma.reminderTarget.findFirstOrThrow({ where: { reminderId } });
    expect(target.nextDueOn.toISOString().slice(0, 10)).toBe('2026-08-13');
    expect(target.lastCompletedOn?.getTime()).toBe(EVENING_IN_CHICAGO.getTime());
    expect(enqueueSearchIndex).toHaveBeenCalledWith('reminder', reminderId, 'upsert');
  });

  it('skips a target already completed today and completes the other', async () => {
    const { token, reminderId } = await seed();
    const cat = await ctx.prisma.category.findFirstOrThrow({
      where: { slug: 'reminder-webhook-route' },
    });
    const item2 = await ctx.prisma.item.create({ data: { name: 'Second', categoryId: cat.id } });
    const a = await ctx.prisma.reminderTarget.findFirstOrThrow({ where: { reminderId } });
    await ctx.prisma.reminderTarget.update({
      where: { id: a.id },
      data: { lastCompletedOn: new Date('2026-07-14T15:00:00Z') },
    });
    const b = await ctx.prisma.reminderTarget.create({
      data: { reminderId, itemId: item2.id, nextDueOn: JUL_14 },
    });

    const res = await call(token);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, completed: 1 });
    const completions = await ctx.prisma.reminderCompletion.findMany({ where: { reminderId } });
    expect(completions).toHaveLength(1);
    expect(completions[0].targetId).toBe(b.id);
    const aAfter = await ctx.prisma.reminderTarget.findUniqueOrThrow({ where: { id: a.id } });
    expect(aAfter.nextDueOn.getTime()).toBe(JUL_14.getTime());
    const bAfter = await ctx.prisma.reminderTarget.findUniqueOrThrow({ where: { id: b.id } });
    expect(bAfter.nextDueOn.toISOString().slice(0, 10)).toBe('2026-08-13');
  });

  it('413s on a declared Content-Length alone, before reading the body', async () => {
    // The body is tiny: only the declared length can trip this, so a 413 here
    // proves the early check refuses before reading (a string body sets no
    // Content-Length, which is why the test above exercises only the read check).
    const { token } = await seed();
    const res = await POST(
      new Request(`http://test/api/reminders/hooks/${token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(20 * 1024) },
        body: '{}',
      }),
      { params: Promise.resolve({ token }) },
    );
    expect(res.status).toBe(413);
    expect(await ctx.prisma.reminderCompletion.count()).toBe(0);
  });

  it('treats null notes as none', async () => {
    const { token, reminderId } = await seed();
    expect((await call(token, JSON.stringify({ notes: null }))).status).toBe(200);
    expect(
      (await ctx.prisma.reminderCompletion.findFirstOrThrow({ where: { reminderId } })).notes,
    ).toBe('Completed via webhook');
  });

  it('413s an oversize body and writes nothing', async () => {
    const { token, reminderId } = await seed();
    const res = await call(token, JSON.stringify({ notes: 'x'.repeat(17 * 1024) }));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ ok: false, error: 'Payload too large' });
    expect(await ctx.prisma.reminderCompletion.count()).toBe(0);
    expect(
      (await ctx.prisma.reminderWebhook.findUniqueOrThrow({ where: { reminderId } })).lastUsedAt,
    ).toBeNull();
  });

  it('appends caller notes; empty notes give the bare prefix', async () => {
    const a = await seed();
    await call(a.token, JSON.stringify({ notes: 'Closed in 11s' }));
    expect(
      (
        await ctx.prisma.reminderCompletion.findFirstOrThrow({
          where: { reminderId: a.reminderId },
        })
      ).notes,
    ).toBe('Completed via webhook — Closed in 11s');

    const b = await seed();
    await call(b.token, JSON.stringify({ notes: '  ' }));
    expect(
      (
        await ctx.prisma.reminderCompletion.findFirstOrThrow({
          where: { reminderId: b.reminderId },
        })
      ).notes,
    ).toBe('Completed via webhook');
  });

  it('a second hit the same house day writes nothing and reports the stored due date', async () => {
    const { token, reminderId } = await seed();
    await call(token);
    const lastUsed = (await ctx.prisma.reminderWebhook.findUniqueOrThrow({ where: { reminderId } }))
      .lastUsedAt;

    vi.setSystemTime(new Date('2026-07-15T03:00:00Z')); // 22:00 CDT, still Jul 14
    const res = await call(token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, alreadyCompleted: true, nextDueOn: '2026-08-13' });
    expect(await ctx.prisma.reminderCompletion.count({ where: { reminderId } })).toBe(1);
    expect(
      (await ctx.prisma.reminderWebhook.findUniqueOrThrow({ where: { reminderId } })).lastUsedAt,
    ).toEqual(lastUsed);
  });

  it('completes again on the next house day', async () => {
    const { token, reminderId } = await seed();
    await call(token);
    vi.setSystemTime(new Date('2026-07-15T18:00:00Z')); // Jul 15 midday Chicago
    const res = await call(token);
    expect(await res.json()).toMatchObject({ ok: true, completed: 1 });
    expect(await ctx.prisma.reminderCompletion.count({ where: { reminderId } })).toBe(2);
  });

  it('404s an unknown token', async () => {
    await seed();
    expect((await call(generateWebhookToken())).status).toBe(404);
  });

  it('404s once the creator is no longer an owner', async () => {
    const { token, reminderId } = await seed();
    await ctx.prisma.reminder.update({ where: { id: reminderId }, data: { notifyUserIds: [] } });
    expect((await call(token)).status).toBe(404);
    expect(await ctx.prisma.reminderCompletion.count()).toBe(0);
  });

  it('409s an inactive reminder', async () => {
    const { token, reminderId } = await seed({ active: false });
    const res = await call(token);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('Reminder is inactive');
    expect(
      (await ctx.prisma.reminderWebhook.findUniqueOrThrow({ where: { reminderId } })).lastUsedAt,
    ).toBeNull();
  });

  it('409s a chore with no targets', async () => {
    const { token, reminderId } = await seed({ kind: 'CHORE', targets: false });
    const res = await call(token);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('Reminder has no targets');
    expect(
      (await ctx.prisma.reminderWebhook.findUniqueOrThrow({ where: { reminderId } })).lastUsedAt,
    ).toBeNull();
  });

  it('one-time reminders return nextDueOn null (no sentinel leak)', async () => {
    const { token } = await seed({ recurrence: { kind: 'once' } });
    const res = await call(token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, completed: 1, nextDueOn: null });
    const again = await call(token);
    expect(await again.json()).toEqual({ ok: true, alreadyCompleted: true, nextDueOn: null });
  });

  it('400s malformed JSON and unknown keys', async () => {
    const { token, reminderId } = await seed();
    const bad = await call(token, '{not json');
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({
      ok: false,
      error: 'Invalid JSON',
      formErrors: ['Invalid JSON'],
      fieldErrors: {},
    });
    const res = await call(token, JSON.stringify({ status: 'failed' }));
    expect(res.status).toBe(400);
    expect((await res.json()).formErrors.length).toBeGreaterThan(0);
    expect(await ctx.prisma.reminderCompletion.count()).toBe(0);
    expect(
      (await ctx.prisma.reminderWebhook.findUniqueOrThrow({ where: { reminderId } })).lastUsedAt,
    ).toBeNull();
  });

  it('revalidates /chores and the reminder page', async () => {
    const { token, reminderId } = await seed({ kind: 'CHORE' });
    await call(token);
    const paths = vi.mocked(revalidatePath).mock.calls.map((c) => c[0]);
    expect(paths).toEqual(expect.arrayContaining(['/chores', `/reminders/${reminderId}`]));
  });

  it('a regenerated token replaces the old one', async () => {
    const { token: oldToken, reminderId } = await seed();
    const newToken = generateWebhookToken();
    await ctx.prisma.reminderWebhook.update({
      where: { reminderId },
      data: { tokenHash: hashWebhookToken(newToken) },
    });
    expect((await call(oldToken)).status).toBe(404);
    expect((await call(newToken)).status).toBe(200);
  });
});

function callBearer(authorization: string | null, body?: string) {
  const headers: Record<string, string> = {};
  if (authorization !== null) headers.authorization = authorization;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return POST_BEARER(
    new Request('http://test/api/reminders/hooks', { method: 'POST', headers, body }),
  );
}

describe('POST /api/reminders/hooks (Authorization: Bearer)', () => {
  it('completes like the path form, notes included', async () => {
    const { token, reminderId } = await seed();
    const res = await callBearer(`Bearer ${token}`, JSON.stringify({ notes: 'held 60 psi' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, completed: 1, nextDueOn: '2026-08-13' });
    const [completion] = await ctx.prisma.reminderCompletion.findMany({ where: { reminderId } });
    expect(completion).toMatchObject({
      completedById: 'u1',
      notes: 'Completed via webhook — held 60 psi',
    });
    const hook = await ctx.prisma.reminderWebhook.findUniqueOrThrow({ where: { reminderId } });
    expect(hook.lastUsedAt?.getTime()).toBe(EVENING_IN_CHICAGO.getTime());
  });

  it('accepts any scheme case and extra spaces (Headers trims the ends)', async () => {
    const { token } = await seed();
    expect((await callBearer(`bearer   ${token}  `)).status).toBe(200);
  });

  it.each([
    ['no header', null],
    ['an empty header', ''],
    ['another scheme', 'Basic dXNlcjpwYXNz'],
    ['a scheme with no token', 'Bearer'],
    ['a token with a space in it', 'Bearer abc def'],
  ])('401s %s, with a Bearer challenge, and writes nothing', async (_, authorization) => {
    await seed();
    const res = await callBearer(authorization);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect(await res.json()).toEqual({ ok: false, error: 'Missing bearer token' });
    expect(await ctx.prisma.reminderCompletion.count()).toBe(0);
  });

  it('404s a well-formed but unknown token, exactly like the path form', async () => {
    await seed();
    const res = await callBearer(`Bearer ${generateWebhookToken()}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: 'Not found' });
    expect(await ctx.prisma.reminderCompletion.count()).toBe(0);
  });

  it('shares the same-day idempotency with the path form', async () => {
    const { token } = await seed();
    expect((await call(token)).status).toBe(200);
    expect(await (await callBearer(`Bearer ${token}`)).json()).toMatchObject({
      ok: true,
      alreadyCompleted: true,
    });
  });
});
