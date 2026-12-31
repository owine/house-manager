import type { JsonObject } from '@zenstackhq/orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotifyJob } from '@/worker/jobs/notify';
import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

// Writes that no other unit or integration test runs. Each test checks the rows
// left behind, bystanders included: a delete or update whose filter was dropped
// succeeds without an error and takes the neighbours with it.

vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => ({ user: { id: 'u1' } })) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/queue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/queue')>()),
  getBoss: vi.fn(async () => ({ send: vi.fn(async () => 'job') })),
}));
vi.mock('@/lib/env', () => ({ getEnv: vi.fn(() => ({ APP_URL: 'http://localhost:3000' })) }));
vi.mock('@/lib/notifications/push', () => ({
  sendPush: vi.fn(async (sub: { endpoint: string }) =>
    sub.endpoint === 'gone' ? { ok: false, reason: 'subscription-gone' } : { ok: true },
  ),
}));

let ctx: IntegrationContext;
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

beforeAll(async () => {
  ctx = await setupIntegration();
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

beforeEach(async () => {
  const db = ctx.prisma;
  await db.serviceRecord.deleteMany();
  await db.reminder.deleteMany();
  await db.attachment.deleteMany();
  await db.part.deleteMany();
  await db.item.deleteMany();
  await db.system.deleteMany();
  await db.category.deleteMany();
  await db.user.deleteMany();
  await db.user.create({ data: { id: 'u1', email: 'u1@example.com' } });
  await db.category.create({ data: { id: 'cat', slug: 'c', name: 'C' } });
  await db.item.createMany({
    data: ['i1', 'i2', 'i3'].map((id) => ({ id, name: id, categoryId: 'cat' })),
  });
  await db.system.create({ data: { id: 's1', name: 's1' } });
  await db.part.create({ data: { id: 'p1', name: 'p1', kind: 'BULB' } });
});

type Target = { itemId: string | null; systemId: string | null; partId: string | null };
const links = (rows: Target[]) => rows.map((t) => t.itemId ?? t.systemId ?? t.partId).sort();

describe('editing what a record is linked to', () => {
  const recordTargets = (serviceRecordId: string) =>
    ctx.prisma.serviceRecordTarget.findMany({
      where: { serviceRecordId },
      orderBy: { id: 'asc' },
    });

  it('service record: adds and removes links, keeps the rest and other records', async () => {
    const { updateServiceRecord } = await import('@/lib/service-records/actions');
    for (const id of ['r1', 'r2']) {
      await ctx.prisma.serviceRecord.create({
        data: {
          id,
          summary: id,
          performedOn: day('2026-03-02'),
          targets: { create: [{ itemId: 'i1' }, { itemId: 'i2' }, { partId: 'p1' }] },
        },
      });
    }
    const before = await recordTargets('r1');
    const other = await recordTargets('r2');

    const result = await updateServiceRecord({
      id: 'r1',
      targets: [{ itemId: 'i1' }, { partId: 'p1' }, { systemId: 's1' }, { itemId: 'i3' }],
    });

    expect(result).toEqual({ ok: true, data: { id: 'r1' } });
    const after = await recordTargets('r1');
    expect(links(after)).toEqual(['i1', 'i3', 'p1', 's1']);
    // Links that stay keep their row; they are not deleted and re-created.
    const kept = before.filter((t) => t.itemId !== 'i2');
    expect(after).toEqual(expect.arrayContaining(kept));
    expect(await recordTargets('r2')).toEqual(other);
    expect(await ctx.prisma.serviceRecord.findUnique({ where: { id: 'r1' } })).toMatchObject({
      summary: 'r1',
      performedOn: day('2026-03-02'),
    });
  });

  it('service record: an empty list removes every link, an absent one removes none', async () => {
    const { updateServiceRecord } = await import('@/lib/service-records/actions');
    await ctx.prisma.serviceRecord.create({
      data: {
        id: 'r1',
        summary: 'r1',
        performedOn: day('2026-03-02'),
        targets: { create: [{ itemId: 'i1' }, { systemId: 's1' }] },
      },
    });

    expect((await updateServiceRecord({ id: 'r1', summary: 'new' })).ok).toBe(true);
    expect(links(await recordTargets('r1'))).toEqual(['i1', 's1']);
    expect((await updateServiceRecord({ id: 'r1', targets: [] })).ok).toBe(true);
    expect(await recordTargets('r1')).toEqual([]);
  });

  it('reminder: a new link takes the earliest due date, kept links keep their own', async () => {
    const { updateReminder } = await import('@/lib/reminders/actions');
    for (const id of ['m1', 'm2']) {
      await ctx.prisma.reminder.create({
        data: {
          id,
          title: id,
          recurrence: { kind: 'interval', every: 1, unit: 'month' },
          notifyUserIds: ['u1'],
          targets: {
            create: [
              { itemId: 'i1', nextDueOn: day('2026-08-01') },
              { itemId: 'i2', nextDueOn: day('2026-07-14') },
              { itemId: 'i3', nextDueOn: day('2026-09-01') },
            ],
          },
        },
      });
    }

    const result = await updateReminder({
      id: 'm1',
      kind: 'REMINDER',
      targets: [{ itemId: 'i1' }, { itemId: 'i2' }, { partId: 'p1' }],
    });

    expect(result).toEqual({ ok: true, data: { id: 'm1' } });
    const due = async (reminderId: string) =>
      Object.fromEntries(
        (await ctx.prisma.reminderTarget.findMany({ where: { reminderId } })).map((t) => [
          t.itemId ?? t.systemId ?? t.partId,
          t.nextDueOn,
        ]),
      );
    expect(await due('m1')).toEqual({
      i1: day('2026-08-01'),
      i2: day('2026-07-14'),
      p1: day('2026-07-14'),
    });
    expect(await due('m2')).toEqual({
      i1: day('2026-08-01'),
      i2: day('2026-07-14'),
      i3: day('2026-09-01'),
    });
  });
});

describe('switches', () => {
  it('pauses one checklist and resumes it', async () => {
    const { setChecklistActive } = await import('@/lib/checklists/actions');
    await ctx.prisma.checklist.deleteMany();
    await ctx.prisma.checklist.createMany({
      data: [
        { id: 'c1', name: 'c1' },
        { id: 'c2', name: 'c2' },
      ],
    });
    const active = async () =>
      (await ctx.prisma.checklist.findMany({ orderBy: { id: 'asc' } })).map((c) => c.active);

    await setChecklistActive({ id: 'c1', active: false });
    expect(await active()).toEqual([false, true]);
    await setChecklistActive({ id: 'c1', active: true });
    expect(await active()).toEqual([true, true]);
  });

  it('leaves one item out of suggestions', async () => {
    const { setIncludeInSuggestions } = await import('@/lib/items/actions');
    await setIncludeInSuggestions({ itemId: 'i2', value: false });
    const items = await ctx.prisma.item.findMany({ orderBy: { id: 'asc' } });
    expect(items.map((i) => i.includeInSuggestions)).toEqual([true, false, true]);
  });
});

describe('notify', () => {
  const job = (channel: NotifyJob['channel']): NotifyJob => ({
    reminderId: 'm1',
    userId: 'u1',
    channel,
    cycle: 'C1',
  });

  beforeEach(async () => {
    await ctx.prisma.reminder.create({
      data: { id: 'm1', title: 'm1', recurrence: { kind: 'once' }, notifyUserIds: ['u1'] },
    });
  });

  it('drops a subscription the push service says is gone, and only that one', async () => {
    const { handleNotify } = await import('@/worker/jobs/notify');
    await ctx.prisma.pushSubscription.createMany({
      data: ['gone', 'live'].map((endpoint) => ({
        userId: 'u1',
        endpoint,
        p256dh: 'p',
        auth: 'a',
      })),
    });

    await handleNotify(job('push'));

    const subs = await ctx.prisma.pushSubscription.findMany();
    expect(subs.map((s) => s.endpoint)).toEqual(['live']);
    expect(await ctx.prisma.notificationLog.findMany()).toMatchObject([{ status: 'sent' }]);
  });

  it('records why an email was skipped when the user has no address', async () => {
    const { handleNotify } = await import('@/worker/jobs/notify');
    await ctx.prisma.user.update({ where: { id: 'u1' }, data: { email: '' } });

    await handleNotify(job('email'));

    expect(await ctx.prisma.notificationLog.findMany()).toMatchObject([
      { status: 'skipped', errorReason: 'no email' },
    ]);
  });
});

describe('chat proposals', () => {
  async function propose(id: string, status: 'PENDING' | 'STALE', payload: JsonObject) {
    await ctx.prisma.chatSession.create({
      data: {
        userId: 'u1',
        title: 't',
        messages: {
          create: {
            role: 'ASSISTANT',
            content: 'c',
            proposals: { create: { id, kind: 'CREATE_NOTE', status, payload } },
          },
        },
      },
    });
  }
  const statusOf = async (id: string) =>
    (await ctx.prisma.chatProposal.findUnique({ where: { id } }))?.status;

  it('goes back to pending when the write fails, so it can be tried again', async () => {
    const { applyProposal } = await import('@/lib/chat/actions');
    await propose('cp1', 'PENDING', {
      kind: 'CREATE_NOTE',
      title: { value: 'T', source: 'user' },
      body: { value: 'B', source: 'user' },
      itemId: 'deleted-item',
    });

    expect(await applyProposal('cp1')).toMatchObject({
      ok: false,
      formError: expect.stringContaining('Could not create the note'),
    });
    expect(await statusOf('cp1')).toBe('PENDING');
    expect(await ctx.prisma.note.count()).toBe(0);
  });

  it('marks a stale proposal invalid when its stored payload no longer parses', async () => {
    const { refreshProposal } = await import('@/lib/chat/actions');
    await propose('cp2', 'STALE', { kind: 'NO_SUCH_KIND' });

    expect(await refreshProposal('cp2')).toMatchObject({ ok: false });
    expect(await statusOf('cp2')).toBe('INVALID');
  });
});

it('an attachment whose text is gone loses its embeddings, and only its own', async () => {
  const { embedEntity } = await import('@/lib/embedding');
  await ctx.prisma.attachment.createMany({
    data: ['a1', 'a2'].map((id) => ({
      id,
      filename: id,
      mimeType: 'application/pdf',
      sizeBytes: 1,
      storagePath: id,
      uploadedById: 'u1',
      itemId: 'i1',
      extractedText: '',
    })),
  });
  const vector = `[${Array(1024).fill(0.1).join(',')}]`;
  for (const id of ['a1', 'a2']) {
    await ctx.prisma.$executeRawUnsafe(
      `INSERT INTO embeddings (id, "entityType", "entityId", "chunkIndex", text, "tokenCount", "contentHash", embedding)
       VALUES ($1, 'ATTACHMENT', $1, 0, 'old', 1, 'old', $2::vector)`,
      id,
      vector,
    );
  }

  expect(await embedEntity('ATTACHMENT', 'a1')).toEqual({ status: 'skipped' });
  const left = await ctx.prisma.embedding.findMany({ select: { entityId: true } });
  expect(left).toEqual([{ entityId: 'a2' }]);
});
