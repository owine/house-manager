import { revalidatePath } from 'next/cache';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { enqueueEmbed } from '@/lib/embedding/enqueue';
import { enqueueSearchIndex } from '@/lib/search/client';
import { signInAs } from './ai/_mock-auth';
import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

// Action-level coverage for lib/warranties/actions.ts. The Prisma-only CRUD
// and constraint tests stay in warranties.test.ts / warranty-multi-target.test.ts.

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
vi.mock('@/lib/search/client', () => ({ enqueueSearchIndex: vi.fn(async () => {}) }));
vi.mock('@/lib/embedding/enqueue', () => ({ enqueueEmbed: vi.fn(async () => {}) }));

let ctx: IntegrationContext;
let actions: typeof import('@/lib/warranties/actions');
let itemId: string;
let systemId: string;

const BASE = {
  provider: 'Samsung Extended Care',
  startsOn: '2026-01-15',
  endsOn: '2029-01-15',
};
const ENDS_ON = new Date(Date.UTC(2029, 0, 15));

beforeAll(async () => {
  ctx = await setupIntegration();
  actions = await import('@/lib/warranties/actions');
  const cat = await ctx.prisma.category.upsert({
    where: { slug: 'warranties-actions' },
    create: { slug: 'warranties-actions', name: 'WarrantiesActions', sortOrder: 96 },
    update: {},
  });
  itemId = (await ctx.prisma.item.create({ data: { name: 'Fridge', categoryId: cat.id } })).id;
  systemId = (await ctx.prisma.system.create({ data: { name: 'HVAC' } })).id;
  await ctx.prisma.user.create({ data: { id: 'u1', email: 'u1@example.com', name: 'U1' } });
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

beforeEach(async () => {
  signInAs('u1');
  vi.mocked(revalidatePath).mockClear();
  vi.mocked(enqueueEmbed).mockClear();
  vi.mocked(enqueueSearchIndex).mockClear();
  await ctx.prisma.reminder.deleteMany();
  await ctx.prisma.attachment.deleteMany();
  await ctx.prisma.warranty.deleteMany();
});

describe('createWarranty', () => {
  it('returns Unauthorized with no session and writes nothing', async () => {
    signInAs(null);
    const r = await actions.createWarranty({ ...BASE, targets: [{ itemId }] });
    expect(r).toEqual({ ok: false, formError: 'Unauthorized' });
    expect(await ctx.prisma.warranty.count()).toBe(0);
  });

  it('returns field errors for a missing provider and an empty target list', async () => {
    const r = await actions.createWarranty({ ...BASE, provider: '', targets: [] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.fieldErrors?.provider).toEqual(['Provider is required']);
    expect(r.fieldErrors?.targets).toBeDefined();
    expect(await ctx.prisma.warranty.count()).toBe(0);
  });

  it('returns a field error on endsOn when it precedes startsOn', async () => {
    const r = await actions.createWarranty({
      ...BASE,
      startsOn: '2029-01-15',
      endsOn: '2026-01-15',
      targets: [{ itemId }],
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.fieldErrors?.endsOn).toEqual(['End date must be on or after start date']);
  });

  it.each([
    ['item', () => ({ itemId: 'no-such-item' }), 'Item not found'],
    ['system', () => ({ systemId: 'no-such-system' }), 'System not found'],
  ])('rejects a missing %s target without writing', async (_label, target, message) => {
    const r = await actions.createWarranty({ ...BASE, targets: [target()] });
    expect(r).toEqual({ ok: false, formError: message });
    expect(await ctx.prisma.warranty.count()).toBe(0);
    expect(await ctx.prisma.reminder.count()).toBe(0);
  });

  it('rejects when only one of several item targets exists', async () => {
    const r = await actions.createWarranty({
      ...BASE,
      targets: [{ itemId }, { itemId: 'no-such-item' }],
    });
    expect(r).toEqual({ ok: false, formError: 'Item not found' });
  });

  it('creates the warranty, its targets and an expiry once-reminder', async () => {
    const r = await actions.createWarranty({
      ...BASE,
      policyNumber: 'POL-1',
      expiryReminderLeadDays: 14,
      targets: [{ itemId }, { systemId }],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;

    const w = await ctx.prisma.warranty.findUniqueOrThrow({
      where: { id: r.data.id },
      include: { targets: true },
    });
    expect(w.provider).toBe('Samsung Extended Care');
    expect(w.endsOn).toEqual(ENDS_ON);
    expect(w.targets.map((t) => [t.itemId, t.systemId]).sort()).toEqual(
      [
        [itemId, null],
        [null, systemId],
      ].sort(),
    );
    expect(enqueueEmbed).toHaveBeenCalledWith('WARRANTY', w.id);

    const reminders = await ctx.prisma.reminder.findMany({ include: { targets: true } });
    expect(reminders).toHaveLength(1);
    const [rem] = reminders;
    expect(rem.title).toBe('Samsung Extended Care warranty expires');
    expect(rem.description).toBe('Policy POL-1. Coverage ends 2029-01-15.');
    expect(rem.recurrence).toEqual({ kind: 'once' });
    expect(rem.leadTimeDays).toBe(14);
    expect(rem.notifyUserIds).toEqual(['u1']);
    // One reminder target per warranty target, each due on the expiry day.
    expect(rem.targets).toHaveLength(2);
    for (const t of rem.targets) expect(t.nextDueOn).toEqual(ENDS_ON);
    expect(rem.targets.map((t) => [t.itemId, t.systemId]).sort()).toEqual(
      [
        [itemId, null],
        [null, systemId],
      ].sort(),
    );
    expect(enqueueSearchIndex).toHaveBeenCalledWith('reminder', rem.id, 'upsert');

    expect(revalidatePath).toHaveBeenCalledWith('/dashboard');
    expect(revalidatePath).toHaveBeenCalledWith(`/items/${itemId}`);
    expect(revalidatePath).toHaveBeenCalledWith(`/systems/${systemId}`);
  });

  it('defaults the reminder lead to 30 days and omits the policy when there is none', async () => {
    // An empty string from the form is treated as absent, not stored as ''.
    const r = await actions.createWarranty({ ...BASE, policyNumber: '', targets: [{ itemId }] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const w = await ctx.prisma.warranty.findUniqueOrThrow({ where: { id: r.data.id } });
    expect(w.policyNumber).toBeNull();
    const rem = await ctx.prisma.reminder.findFirstOrThrow();
    expect(rem.description).toBe('Coverage ends 2029-01-15.');
    expect(rem.leadTimeDays).toBe(30);
  });

  it('creates no reminder when createExpiryReminder is false', async () => {
    const r = await actions.createWarranty({
      ...BASE,
      createExpiryReminder: false,
      targets: [{ itemId }],
    });
    expect(r.ok).toBe(true);
    expect(await ctx.prisma.reminder.count()).toBe(0);
    expect(enqueueSearchIndex).not.toHaveBeenCalled();
  });
});

describe('deleteWarranty', () => {
  async function seedWarranty(targets: { itemId?: string; systemId?: string }[]) {
    return ctx.prisma.warranty.create({
      data: {
        provider: 'P',
        startsOn: new Date(Date.UTC(2026, 0, 1)),
        endsOn: ENDS_ON,
        targets: { create: targets },
      },
    });
  }

  it('returns Unauthorized with no session and keeps the row', async () => {
    const w = await seedWarranty([{ itemId }]);
    signInAs(null);
    expect(await actions.deleteWarranty(w.id)).toEqual({ ok: false, formError: 'Unauthorized' });
    expect(await ctx.prisma.warranty.count()).toBe(1);
  });

  it('returns not-found for an unknown id', async () => {
    expect(await actions.deleteWarranty('no-such-warranty')).toEqual({
      ok: false,
      formError: 'Warranty not found',
    });
    expect(enqueueEmbed).not.toHaveBeenCalled();
  });

  it('deletes the warranty and tombstones its own and its attachments’ embeddings', async () => {
    const w = await seedWarranty([{ itemId }, { systemId }]);
    const a1 = await ctx.prisma.attachment.create({
      data: { warrantyId: w.id, uploadedById: 'u1', externalUrl: 'https://example.com/a' },
    });
    const a2 = await ctx.prisma.attachment.create({
      data: { warrantyId: w.id, uploadedById: 'u1', externalUrl: 'https://example.com/b' },
    });

    expect(await actions.deleteWarranty(w.id)).toEqual({ ok: true, data: undefined });

    expect(await ctx.prisma.warranty.findUnique({ where: { id: w.id } })).toBeNull();
    // The FK cascade took the attachment rows...
    expect(await ctx.prisma.attachment.count()).toBe(0);
    // ...but nothing cascades into `embeddings`, so each needs a tombstone.
    expect(enqueueEmbed).toHaveBeenCalledWith('WARRANTY', w.id);
    expect(enqueueEmbed).toHaveBeenCalledWith('ATTACHMENT', a1.id);
    expect(enqueueEmbed).toHaveBeenCalledWith('ATTACHMENT', a2.id);
    expect(enqueueEmbed).toHaveBeenCalledTimes(3);

    expect(revalidatePath).toHaveBeenCalledWith('/dashboard');
    expect(revalidatePath).toHaveBeenCalledWith(`/items/${itemId}`);
    expect(revalidatePath).toHaveBeenCalledWith(`/systems/${systemId}`);
  });
});
