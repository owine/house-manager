import { revalidatePath } from 'next/cache';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { signInAs } from './ai/_mock-auth';
import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

// Action-level coverage for lib/house-profile/actions.ts. The Prisma-only
// singleton tests stay in house-profile.test.ts.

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
let actions: typeof import('@/lib/house-profile/actions');

beforeAll(async () => {
  ctx = await setupIntegration();
  actions = await import('@/lib/house-profile/actions');
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

beforeEach(async () => {
  signInAs('u1');
  vi.mocked(revalidatePath).mockClear();
  await ctx.prisma.houseProfile.deleteMany();
});

describe('saveHouseProfile', () => {
  it('returns Unauthorized with no session and writes nothing', async () => {
    signInAs(null);
    const r = await actions.saveHouseProfile({ location: 'Chicago' });
    expect(r).toEqual({ ok: false, formError: 'Unauthorized' });
    expect(await ctx.prisma.houseProfile.count()).toBe(0);
  });

  it('rejects an unknown timezone and an unknown property type', async () => {
    const r = await actions.saveHouseProfile({ timezone: 'Mars/Olympus', propertyType: 'castle' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.fieldErrors?.timezone).toEqual(['Not a recognised IANA timezone']);
    expect(r.fieldErrors?.propertyType).toBeDefined();
    expect(await ctx.prisma.houseProfile.count()).toBe(0);
  });

  it('creates the singleton on first save, defaulting the timezone to UTC', async () => {
    const r = await actions.saveHouseProfile({
      location: 'Chicago',
      climateZone: '5A',
      propertyType: 'single-family',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const row = await ctx.prisma.houseProfile.findUniqueOrThrow({ where: { id: r.data.id } });
    expect(row).toMatchObject({
      location: 'Chicago',
      climateZone: '5A',
      propertyType: 'single-family',
      timezone: 'UTC',
    });
    expect(revalidatePath).toHaveBeenCalledWith('/settings');
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard');
  });

  it('updates the same row on a second save and clears emptied fields', async () => {
    const first = await actions.saveHouseProfile({
      location: 'Chicago',
      climateZone: '5A',
      propertyType: 'condo',
      timezone: 'America/Chicago',
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    // Empty form fields arrive as '' and must clear the column, not store ''.
    const second = await actions.saveHouseProfile({
      location: '',
      climateZone: '',
      timezone: 'America/Denver',
    });
    expect(second).toEqual({ ok: true, data: { id: first.data.id } });

    expect(await ctx.prisma.houseProfile.count()).toBe(1);
    const row = await ctx.prisma.houseProfile.findUniqueOrThrow({ where: { id: first.data.id } });
    expect(row).toMatchObject({
      location: null,
      climateZone: null,
      propertyType: null,
      timezone: 'America/Denver',
    });
  });
});
