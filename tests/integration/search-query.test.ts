import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SEARCH_INDEX_NAME } from '@/lib/search/client';
import { INDEX_SETTINGS } from '@/lib/search/schema';
import {
  type IntegrationContext,
  setupIntegration,
  teardownIntegration,
  waitForMeiliTask,
} from './helpers';

vi.mock('@/lib/env', () => ({
  getEnv: vi.fn(() => ({
    MEILI_HOST: process.env.MEILI_HOST,
    MEILI_KEY: process.env.MEILI_KEY,
  })),
}));

let ctx: IntegrationContext;
let searchAll: typeof import('@/lib/search/queries').searchAll;

beforeAll(async () => {
  ctx = await setupIntegration();
  await ctx.meili.createIndex(SEARCH_INDEX_NAME, { primaryKey: 'id' }).catch(() => {});
  const idx = ctx.meili.index(SEARCH_INDEX_NAME);
  await idx.updateSettings(INDEX_SETTINGS as unknown as Parameters<typeof idx.updateSettings>[0]);
  // Dynamic import AFTER setupIntegration sets env vars
  searchAll = (await import('@/lib/search/queries')).searchAll;
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

beforeEach(async () => {
  const idx = ctx.meili.index(SEARCH_INDEX_NAME);
  await waitForMeiliTask(ctx.meili, (await idx.deleteAllDocuments()).taskUid);
  await waitForMeiliTask(
    ctx.meili,
    (
      await idx.addDocuments([
        {
          id: 'item-i1',
          kind: 'item',
          recordId: 'i1',
          title: 'Furnace',
          body: 'Lennox XC25',
          tags: [],
          itemName: 'Furnace',
          itemId: 'i1',
          categorySlug: 'hvac',
          href: '/items/i1',
          iconHint: '📦',
          updatedAt: 1700000000,
        },
        {
          id: 'service-s1',
          kind: 'service',
          recordId: 's1',
          title: 'Annual tune-up',
          body: 'replaced filter',
          tags: [],
          itemName: 'Furnace',
          itemId: 'i1',
          categorySlug: null,
          href: '/service/s1',
          iconHint: '🔧',
          updatedAt: 1700001000,
        },
        {
          id: 'reminder-r1',
          kind: 'reminder',
          recordId: 'r1',
          title: 'Replace HVAC filter',
          body: 'use MERV 13',
          tags: [],
          itemName: 'Furnace',
          itemId: 'i1',
          categorySlug: null,
          href: '/reminders/r1',
          iconHint: '⏰',
          updatedAt: 1700002000,
        },
        {
          // itemId carries both filter metacharacters, so the escaping in
          // searchAll is exercised against Meili's real filter parser.
          id: 'item-odd',
          kind: 'item',
          recordId: 'odd',
          title: 'Boiler',
          body: '',
          tags: [],
          itemName: 'Boiler',
          itemId: 'a\\b"c',
          categorySlug: null,
          href: '/items/odd',
          iconHint: '📦',
          updatedAt: 1700003000,
        },
        {
          // Same title, different itemId: proves the escaped filter is
          // applied, not merely that `boiler` has one match.
          id: 'item-decoy',
          kind: 'item',
          recordId: 'decoy',
          title: 'Boiler',
          body: '',
          tags: [],
          itemName: 'Boiler',
          itemId: 'a\\b',
          categorySlug: null,
          href: '/items/decoy',
          iconHint: '📦',
          updatedAt: 1700004000,
        },
      ])
    ).taskUid,
  );
});

describe('searchAll', () => {
  it('returns hits matching the query', async () => {
    const r = await searchAll({ q: 'furnace', limit: 20, offset: 0 });
    expect(r.hits.length).toBeGreaterThan(0);
    expect(r.hits.some((h) => h.id === 'item-i1')).toBe(true);
  });

  it('matches via denormalized itemName', async () => {
    const r = await searchAll({ q: 'furnace', limit: 20, offset: 0 });
    expect(r.hits.some((h) => h.id === 'reminder-r1')).toBe(true);
    expect(r.hits.some((h) => h.id === 'service-s1')).toBe(true);
  });

  it('filters by kind', async () => {
    const r = await searchAll({ q: 'furnace', kind: 'reminder', limit: 20, offset: 0 });
    expect(r.hits).toHaveLength(1);
    expect(r.hits[0].kind).toBe('reminder');
  });

  it('returns facet counts even when filtered', async () => {
    const r = await searchAll({ q: 'furnace', kind: 'reminder', limit: 20, offset: 0 });
    expect(r.facets.kind?.item).toBe(1);
    expect(r.facets.kind?.reminder).toBe(1);
    expect(r.facets.kind?.service).toBe(1);
  });

  it('filters by an itemId containing a backslash and a quote', async () => {
    const r = await searchAll({ q: 'boiler', itemId: 'a\\b"c', limit: 20, offset: 0 });
    expect(r.hits.map((h) => h.id)).toEqual(['item-odd']);
  });

  // Escaping `"` but not `\` let a trailing backslash in itemId turn the
  // inserted `\"` into `\\"` (escaped backslash + string end), closing the
  // quoted value early so the rest of itemId parsed as filter syntax.
  it.each([
    'zz\\',
    'zz\\" OR kind = item OR itemId = i1 OR itemId = zz\\',
    'zz\\" OR itemId EXISTS OR itemId = "',
  ])('treats a hostile itemId as one literal value: %s', async (itemId) => {
    const r = await searchAll({ q: 'furnace', itemId, limit: 20, offset: 0 });
    expect(r.hits).toHaveLength(0);
  });

  it('empty q returns empty without calling Meilisearch', async () => {
    const r = await searchAll({ q: '', limit: 20, offset: 0 });
    expect(r.hits).toHaveLength(0);
    expect(r.total).toBe(0);
  });
});
