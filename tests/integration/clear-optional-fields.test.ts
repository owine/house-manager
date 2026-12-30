import { Decimal } from 'decimal.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { signInAs } from './ai/_mock-auth';
import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

// Clearing an optional text field in an edit form must clear the column.
//
// The forms render optional text inputs as `value={field.value ?? ''}`, so a
// field the user empties is submitted as ''. The update actions used to map ''
// to undefined, and Prisma's update reads undefined as "leave this column
// alone": the save reported success and the old value stayed.
//
// The other half matters as much: a field the caller does not send at all must
// still be left alone, so clearing never turns into "null everything omitted".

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
let vendors: typeof import('@/lib/vendors/actions');
let systems: typeof import('@/lib/systems/actions');
let serviceRecords: typeof import('@/lib/service-records/actions');

beforeAll(async () => {
  ctx = await setupIntegration();
  vendors = await import('@/lib/vendors/actions');
  systems = await import('@/lib/systems/actions');
  serviceRecords = await import('@/lib/service-records/actions');
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

beforeEach(async () => {
  signInAs('u1');
  await ctx.prisma.serviceRecord.deleteMany();
  await ctx.prisma.system.deleteMany();
  await ctx.prisma.vendor.deleteMany();
});

describe('updateVendor', () => {
  const FULL = {
    kind: 'HVAC',
    phone: '555-0100',
    email: 'office@acme.example',
    website: 'https://acme.example',
    address: '1 Main St',
    notes: 'Ask for Sam',
  };

  it('clears every optional field the form submits as empty', async () => {
    const v = await ctx.prisma.vendor.create({ data: { name: 'Acme', ...FULL } });
    const r = await vendors.updateVendor({
      id: v.id,
      name: 'Acme',
      kind: '',
      phone: '',
      email: '',
      website: '',
      address: '',
      notes: '',
      tags: [],
    });
    expect(r).toEqual({ ok: true, data: { id: v.id } });
    const after = await ctx.prisma.vendor.findUniqueOrThrow({ where: { id: v.id } });
    expect(after).toMatchObject({
      name: 'Acme',
      kind: null,
      phone: null,
      email: null,
      website: null,
      address: null,
      notes: null,
    });
  });

  it('leaves fields the caller did not send untouched', async () => {
    const v = await ctx.prisma.vendor.create({ data: { name: 'Acme', ...FULL } });
    const r = await vendors.updateVendor({ id: v.id, name: 'Acme Heating', tags: [] });
    expect(r.ok).toBe(true);
    const after = await ctx.prisma.vendor.findUniqueOrThrow({ where: { id: v.id } });
    expect(after).toMatchObject({ name: 'Acme Heating', ...FULL });
  });
});

describe('updateSystem', () => {
  it('clears kind, location and notes when submitted empty', async () => {
    const s = await ctx.prisma.system.create({
      data: { name: 'HVAC', kind: 'Forced air', location: 'Basement', notes: 'Filter 16x25' },
    });
    const r = await systems.updateSystem({
      id: s.id,
      name: 'HVAC',
      kind: '',
      location: '',
      notes: '',
    });
    expect(r).toEqual({ ok: true, data: { id: s.id } });
    const after = await ctx.prisma.system.findUniqueOrThrow({ where: { id: s.id } });
    expect(after).toMatchObject({ name: 'HVAC', kind: null, location: null, notes: null });
  });

  it('leaves fields the caller did not send untouched', async () => {
    const s = await ctx.prisma.system.create({
      data: { name: 'HVAC', kind: 'Forced air', location: 'Basement', notes: 'Filter 16x25' },
    });
    const r = await systems.updateSystem({ id: s.id, name: 'Furnace' });
    expect(r.ok).toBe(true);
    const after = await ctx.prisma.system.findUniqueOrThrow({ where: { id: s.id } });
    expect(after).toMatchObject({
      name: 'Furnace',
      kind: 'Forced air',
      location: 'Basement',
      notes: 'Filter 16x25',
    });
  });
});

describe('updateSystem: install date and cost', () => {
  it('clears both when sent as null (what the form sends for a cleared input)', async () => {
    const s = await ctx.prisma.system.create({
      data: {
        name: 'HVAC',
        installDate: new Date(Date.UTC(2024, 2, 1)),
        installCost: new Decimal(4500),
      },
    });
    const r = await systems.updateSystem({
      id: s.id,
      name: 'HVAC',
      installDate: null,
      installCost: null,
    });
    expect(r).toEqual({ ok: true, data: { id: s.id } });
    const after = await ctx.prisma.system.findUniqueOrThrow({ where: { id: s.id } });
    expect(after.installDate).toBeNull();
    expect(after.installCost).toBeNull();
  });
});

describe('updateServiceRecord', () => {
  async function seed() {
    return ctx.prisma.serviceRecord.create({
      data: {
        summary: 'Mowed the lawn',
        notes: 'Front and back',
        selfPerformed: true,
        performedOn: new Date(Date.UTC(2026, 5, 1)),
      },
    });
  }

  it('clears notes when submitted empty', async () => {
    const rec = await seed();
    const r = await serviceRecords.updateServiceRecord({
      id: rec.id,
      summary: 'Mowed the lawn',
      notes: '',
    });
    expect(r).toEqual({ ok: true, data: { id: rec.id } });
    const after = await ctx.prisma.serviceRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(after.notes).toBeNull();
    expect(after.summary).toBe('Mowed the lawn');
  });

  it('clears cost when sent as null, rather than coercing it to 0', async () => {
    const rec = await ctx.prisma.serviceRecord.update({
      where: { id: (await seed()).id },
      data: { cost: new Decimal(120) },
    });
    const r = await serviceRecords.updateServiceRecord({
      id: rec.id,
      summary: 'Mowed the lawn',
      cost: null,
    });
    expect(r).toEqual({ ok: true, data: { id: rec.id } });
    const after = await ctx.prisma.serviceRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(after.cost).toBeNull();
  });

  it('leaves notes untouched when the caller does not send them', async () => {
    const rec = await seed();
    const r = await serviceRecords.updateServiceRecord({ id: rec.id, summary: 'Edged the lawn' });
    expect(r.ok).toBe(true);
    const after = await ctx.prisma.serviceRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(after).toMatchObject({ summary: 'Edged the lawn', notes: 'Front and back' });
  });
});
