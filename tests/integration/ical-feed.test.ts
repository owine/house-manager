import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

vi.mock('@/lib/env', () => ({
  getEnv: vi.fn(() => ({ APP_URL: 'http://localhost:3000' })),
}));

let ctx: IntegrationContext;
let itemId: string;
let itemId2: string;
let GET: typeof import('@/app/api/calendar/[token]/route').GET;

beforeAll(async () => {
  ctx = await setupIntegration();
  const route = await import('@/app/api/calendar/[token]/route');
  GET = route.GET;
  const cat = await ctx.prisma.category.upsert({
    where: { slug: 'ical-feed-test' },
    create: { slug: 'ical-feed-test', name: 'IcalFeedTest', sortOrder: 999 },
    update: {},
  });
  const item = await ctx.prisma.item.create({ data: { name: 'Test Item', categoryId: cat.id } });
  itemId = item.id;
  const item2 = await ctx.prisma.item.create({ data: { name: 'Test Item 2', categoryId: cat.id } });
  itemId2 = item2.id;
}, 180_000);
afterAll(async () => {
  await teardownIntegration(ctx);
});

beforeEach(async () => {
  await ctx.prisma.reminder.deleteMany();
  await ctx.prisma.session.deleteMany();
  await ctx.prisma.account.deleteMany();
  await ctx.prisma.user.deleteMany();
  await ctx.prisma.user.create({
    data: { id: 'u1', email: 'u1@example.com', name: 'U1', icsToken: 'tok-abc' },
  });
});

async function fetchFeed(token: string): Promise<string> {
  const res = await GET(new Request(`http://test/api/calendar/${token}.ics`), {
    params: Promise.resolve({ token: `${token}.ics` }),
  });
  expect(res.status).toBe(200);
  return res.text();
}

function get(token: string) {
  return GET(new Request(`http://test/api/calendar/${token}`), {
    params: Promise.resolve({ token }),
  });
}

describe('ICS feed route — token lookup', () => {
  it('strips a trailing .ics before looking the token up', async () => {
    const withSuffix = await get('tok-abc.ics');
    expect(withSuffix.status).toBe(200);
    expect(withSuffix.headers.get('content-type')).toBe('text/calendar; charset=utf-8');
    // The bare token is the same feed.
    expect((await get('tok-abc')).status).toBe(200);
  });

  it('returns 404 for an unknown token, with or without .ics', async () => {
    expect((await get('nope')).status).toBe(404);
    expect((await get('nope.ics')).status).toBe(404);
  });

  it('strips only the suffix: a token that merely contains ".ics" is looked up whole', async () => {
    await ctx.prisma.user.update({ where: { id: 'u1' }, data: { icsToken: 'a.icsb' } });
    expect((await get('a.icsb')).status).toBe(200);
    expect((await get('a.icsb.ics')).status).toBe(200);
    expect((await get('a')).status).toBe(404);
  });
});

describe('ICS feed route', () => {
  it('shows a recurring reminder with a ✅ completed event on the completion date', async () => {
    const reminder = await ctx.prisma.reminder.create({
      data: {
        title: 'Replace HVAC filter',
        description: 'use MERV 13',
        recurrence: { kind: 'interval', every: 30, unit: 'day' },
        leadTimeDays: 3,
        notifyUserIds: ['u1'],
        targets: { create: { itemId, nextDueOn: new Date('2026-06-30T00:00:00Z') } },
      },
      include: { targets: true },
    });
    await ctx.prisma.reminderCompletion.create({
      data: {
        reminderId: reminder.id,
        targetId: reminder.targets[0].id,
        completedById: 'u1',
        completedOn: new Date('2026-05-04T10:00:00Z'),
      },
    });

    const text = await fetchFeed('tok-abc');
    expect(text).toContain('SUMMARY:✅ Replace HVAC filter');
    expect(text).toContain('SUMMARY:Replace HVAC filter'); // the due/projected series too
  });

  it('omits the year-9999 sentinel event for a completed one-shot but keeps the ✅', async () => {
    const reminder = await ctx.prisma.reminder.create({
      data: {
        title: 'Register warranty',
        recurrence: { kind: 'once' },
        leadTimeDays: 3,
        notifyUserIds: ['u1'],
        targets: { create: { itemId, nextDueOn: new Date('9999-12-31T00:00:00.000Z') } },
      },
      include: { targets: true },
    });
    await ctx.prisma.reminderCompletion.create({
      data: {
        reminderId: reminder.id,
        targetId: reminder.targets[0].id,
        completedById: 'u1',
        completedOn: new Date('2026-05-04T10:00:00Z'),
      },
    });

    const text = await fetchFeed('tok-abc');
    expect(text).toContain('SUMMARY:✅ Register warranty');
    expect(text).not.toContain('9999');
  });

  it('deduplicates completions across targets: two targets completed on the same UTC day render one ✅', async () => {
    const reminder = await ctx.prisma.reminder.create({
      data: {
        title: 'Replace smoke detector battery',
        recurrence: { kind: 'once' },
        leadTimeDays: 3,
        notifyUserIds: ['u1'],
        targets: {
          create: [
            { itemId, nextDueOn: new Date('9999-12-31T00:00:00.000Z') },
            { itemId: itemId2, nextDueOn: new Date('9999-12-31T00:00:00.000Z') },
          ],
        },
      },
      include: { targets: true },
    });
    // Both targets completed on the same UTC day (different hours)
    await ctx.prisma.reminderCompletion.create({
      data: {
        reminderId: reminder.id,
        targetId: reminder.targets[0].id,
        completedById: 'u1',
        completedOn: new Date('2026-05-15T08:00:00Z'),
      },
    });
    await ctx.prisma.reminderCompletion.create({
      data: {
        reminderId: reminder.id,
        targetId: reminder.targets[1].id,
        completedById: 'u1',
        completedOn: new Date('2026-05-15T14:00:00Z'),
      },
    });

    const text = await fetchFeed('tok-abc');
    // Only ONE ✅ summary line should appear (deduped by UTC day across both targets)
    const completedCount = text.split('SUMMARY:✅ Replace smoke detector battery').length - 1;
    expect(completedCount).toBe(1);
  });

  it('keeps both the ✅ and the plain due event when they fall on the same UTC day', async () => {
    const due = new Date('2026-05-10T00:00:00Z');
    const reminder = await ctx.prisma.reminder.create({
      data: {
        title: 'Test collision',
        recurrence: { kind: 'once' },
        leadTimeDays: 3,
        notifyUserIds: ['u1'],
        targets: { create: { itemId, nextDueOn: due } },
      },
      include: { targets: true },
    });
    await ctx.prisma.reminderCompletion.create({
      data: {
        reminderId: reminder.id,
        targetId: reminder.targets[0].id,
        completedById: 'u1',
        completedOn: new Date('2026-05-10T08:00:00Z'),
      },
    });

    const text = await fetchFeed('tok-abc');
    expect(text).toContain('SUMMARY:✅ Test collision');
    expect(text).toContain('SUMMARY:Test collision');
    expect((text.match(/BEGIN:VEVENT/g) ?? []).length).toBe(2);
  });
});
