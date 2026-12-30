import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  calDaysOut,
  type IntegrationContext,
  setupIntegration,
  teardownIntegration,
} from './helpers';

// The embedded text is hashed, and embed.backfill re-embeds (a paid call) any
// row whose hash moved. A relation read without an ORDER BY comes back in
// whatever order Postgres likes, so every list that reaches the text needs one.
const embeddedTexts: string[][] = [];
vi.mock('@/lib/embedding/voyage', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/embedding/voyage')>();
  return {
    ...orig,
    embedTexts: vi.fn(async (texts: string[]) => {
      embeddedTexts.push(texts);
      return texts.map(() => new Array(1024).fill(0.001));
    }),
  };
});

let ctx: IntegrationContext;
let embedding: typeof import('@/lib/embedding');
let alpha: string;
let beta: string;

beforeAll(async () => {
  ctx = await setupIntegration();
  embedding = await import('@/lib/embedding');
  const category = await ctx.prisma.category.create({ data: { slug: 'order', name: 'Order' } });
  const item = (name: string) =>
    ctx.prisma.item.create({ data: { name, categoryId: category.id }, select: { id: true } });
  alpha = (await item('Alpha furnace')).id;
  beta = (await item('Beta boiler')).id;
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

beforeEach(() => {
  embeddedTexts.length = 0;
});

async function embeddedText(type: 'PART' | 'SERVICE_RECORD' | 'WARRANTY', id: string) {
  expect((await embedding.embedEntity(type, id)).status).toBe('embedded');
  return (embeddedTexts[0] ?? []).join('\n');
}

function expectAlphaFirst(text: string) {
  expect(text).toContain('Alpha furnace');
  expect(text.indexOf('Alpha furnace')).toBeLessThan(text.indexOf('Beta boiler'));
}

// Each case inserts the later id first, so physical order is the wrong order.
describe('lists in the embedded text are ordered by id', () => {
  it('part links', async () => {
    const { id: partId } = await ctx.prisma.part.create({ data: { name: 'Filter' } });
    await ctx.prisma.partLink.create({ data: { id: 'pl-2', partId, itemId: beta } });
    await ctx.prisma.partLink.create({ data: { id: 'pl-1', partId, itemId: alpha } });

    expectAlphaFirst(await embeddedText('PART', partId));
  });

  it('service record targets', async () => {
    const { id: serviceRecordId } = await ctx.prisma.serviceRecord.create({
      data: { summary: 'Annual tune-up', performedOn: calDaysOut(-1) },
    });
    const target = (id: string, itemId: string) =>
      ctx.prisma.serviceRecordTarget.create({ data: { id, serviceRecordId, itemId } });
    await target('srt-2', beta);
    await target('srt-1', alpha);

    expectAlphaFirst(await embeddedText('SERVICE_RECORD', serviceRecordId));
  });

  it('warranty targets', async () => {
    const { id: warrantyId } = await ctx.prisma.warranty.create({
      data: { provider: 'Acme', startsOn: calDaysOut(-1), endsOn: calDaysOut(365) },
    });
    const target = (id: string, itemId: string) =>
      ctx.prisma.warrantyTarget.create({ data: { id, warrantyId, itemId } });
    await target('wt-2', beta);
    await target('wt-1', alpha);

    expectAlphaFirst(await embeddedText('WARRANTY', warrantyId));
  });
});
