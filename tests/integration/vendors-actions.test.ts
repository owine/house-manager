import { revalidatePath } from 'next/cache';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { enqueueVendorRenameCascade } from '@/lib/rename-cascade';
import { enqueueSearchIndex } from '@/lib/search/client';
import { signInAs } from './ai/_mock-auth';
import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

// Action-level coverage for createVendor / updateVendor / deleteVendor. The
// mediated delete flows are covered in vendor-delete-flow.test.ts, and the
// Prisma-only CRUD tests stay in vendors.test.ts, and clearing optional fields
// on update is covered in clear-optional-fields.test.ts.
//
// Updates send `tags` explicitly: updateVendorSchema is a `.partial()` of a
// schema with `tags: .default([])`, so an update that omits tags resets them
// (see CLAUDE.md). The form sends every field, and so do these tests.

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
vi.mock('@/lib/rename-cascade', () => ({ enqueueVendorRenameCascade: vi.fn(async () => {}) }));

let ctx: IntegrationContext;
let actions: typeof import('@/lib/vendors/actions');

beforeAll(async () => {
  ctx = await setupIntegration();
  actions = await import('@/lib/vendors/actions');
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

beforeEach(async () => {
  signInAs('u1');
  vi.mocked(revalidatePath).mockClear();
  vi.mocked(enqueueSearchIndex).mockClear();
  vi.mocked(enqueueVendorRenameCascade).mockClear();
  await ctx.prisma.itemVendor.deleteMany();
  await ctx.prisma.systemVendor.deleteMany();
  await ctx.prisma.vendor.deleteMany();
});

describe('createVendor', () => {
  it('returns Unauthorized with no session and writes nothing', async () => {
    signInAs(null);
    expect(await actions.createVendor({ name: 'Acme' })).toEqual({
      ok: false,
      formError: 'Unauthorized',
    });
    expect(await ctx.prisma.vendor.count()).toBe(0);
  });

  it('returns field errors for a missing name, a bad email and a javascript: website', async () => {
    const r = await actions.createVendor({
      name: '',
      email: 'not-an-email',
      website: 'javascript:alert(1)',
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.fieldErrors?.name).toEqual(['Name is required']);
    expect(r.fieldErrors?.email).toBeDefined();
    expect(r.fieldErrors?.website).toBeDefined();
    expect(await ctx.prisma.vendor.count()).toBe(0);
  });

  it('creates the vendor, storing empty optional fields as null', async () => {
    const r = await actions.createVendor({
      name: 'Acme HVAC',
      kind: 'HVAC',
      email: '',
      website: '',
      tags: ['hvac'],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const v = await ctx.prisma.vendor.findUniqueOrThrow({ where: { id: r.data.id } });
    expect(v).toMatchObject({
      name: 'Acme HVAC',
      kind: 'HVAC',
      email: null,
      website: null,
      tags: ['hvac'],
    });
    expect(enqueueSearchIndex).toHaveBeenCalledWith('vendor', v.id, 'upsert');
    expect(revalidatePath).toHaveBeenCalledWith('/vendors');
  });
});

describe('updateVendor', () => {
  it('returns Unauthorized with no session and keeps the vendor', async () => {
    const v = await ctx.prisma.vendor.create({ data: { name: 'Acme' } });
    signInAs(null);
    expect(await actions.updateVendor({ id: v.id, name: 'Renamed', tags: [] })).toEqual({
      ok: false,
      formError: 'Unauthorized',
    });
    expect((await ctx.prisma.vendor.findUniqueOrThrow({ where: { id: v.id } })).name).toBe('Acme');
  });

  it('returns field errors without an id or with an empty name', async () => {
    const noId = await actions.updateVendor({ name: 'Renamed' });
    expect(noId.ok).toBe(false);
    if (noId.ok) return;
    expect(noId.fieldErrors?.id).toBeDefined();

    const v = await ctx.prisma.vendor.create({ data: { name: 'Acme' } });
    const blank = await actions.updateVendor({ id: v.id, name: '' });
    expect(blank.ok).toBe(false);
    if (blank.ok) return;
    expect(blank.fieldErrors?.name).toEqual(['Name is required']);
  });

  it('updates fields, re-indexes and cascades the rename to dependent embeddings', async () => {
    const v = await ctx.prisma.vendor.create({
      data: { name: 'Acme', phone: '555-0100', tags: ['old'] },
    });
    const r = await actions.updateVendor({
      id: v.id,
      name: 'Acme Heating',
      phone: '555-0199',
      tags: ['hvac'],
    });
    expect(r).toEqual({ ok: true, data: { id: v.id } });
    const after = await ctx.prisma.vendor.findUniqueOrThrow({ where: { id: v.id } });
    expect(after).toMatchObject({ name: 'Acme Heating', phone: '555-0199', tags: ['hvac'] });
    expect(enqueueSearchIndex).toHaveBeenCalledWith('vendor', v.id, 'upsert');
    expect(enqueueVendorRenameCascade).toHaveBeenCalledWith(v.id);
    expect(revalidatePath).toHaveBeenCalledWith('/vendors');
    expect(revalidatePath).toHaveBeenCalledWith(`/vendors/${v.id}`);
  });
});

describe('deleteVendor (legacy wrapper)', () => {
  it('returns Unauthorized with no session and keeps the vendor', async () => {
    const v = await ctx.prisma.vendor.create({ data: { name: 'Acme' } });
    signInAs(null);
    expect(await actions.deleteVendor(v.id)).toEqual({ ok: false, formError: 'Unauthorized' });
    expect(await ctx.prisma.vendor.count()).toBe(1);
  });

  it('deletes an unlinked vendor and de-indexes it', async () => {
    const v = await ctx.prisma.vendor.create({ data: { name: 'Acme' } });
    expect(await actions.deleteVendor(v.id)).toEqual({ ok: true });
    expect(await ctx.prisma.vendor.count()).toBe(0);
    expect(enqueueSearchIndex).toHaveBeenCalledWith('vendor', v.id, 'delete');
  });
});
