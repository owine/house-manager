import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ListParams } from '@/lib/url-params';
import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

// What the list and detail pages read. The e2e suite loads those pages but
// asserts little about their contents, so a query that filtered, sorted or paged
// wrongly could pass it. Every id here is chosen so that id order differs from
// both insertion order and link order: a query that forgets its ORDER BY fails.

vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => ({ user: { id: 'u1' } })) }));

let ctx: IntegrationContext;

const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const params = (over: Partial<ListParams> = {}): ListParams => ({
  page: 1,
  pageSize: 50,
  filters: {},
  ...over,
});
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

beforeAll(async () => {
  ctx = await setupIntegration();
  const db = ctx.prisma;
  await db.user.create({ data: { id: 'u1', email: 'u1@example.com', icsToken: 'ics' } });
  await db.category.create({ data: { id: 'cat-a', slug: 'hvac', name: 'HVAC', sortOrder: 2 } });
  await db.category.create({ data: { id: 'cat-b', slug: 'tool', name: 'Tool', sortOrder: 1 } });
  await db.vendor.createMany({
    data: [
      { id: 'v2', name: "O'Brien 100%", kind: 'hvac', tags: ["we'ird", 'x,y'], notes: 'Furnace' },
      { id: 'v1', name: 'Acme', kind: 'plumbing', tags: ['x'] },
    ],
  });
  await db.system.createMany({
    data: [
      { id: 's2', name: 'Furnace system', installDate: day('2019-10-08') },
      { id: 's1', name: 'Attic', archivedAt: new Date() },
    ],
  });
  // Newest first is i1, then i7 and i9 tied, then i5: not the order by name.
  await db.item.createMany({
    data: [
      {
        id: 'i9',
        name: 'Same',
        categoryId: 'cat-a',
        location: 'Attic',
        systemId: 's2',
        createdAt: day('2026-06-02'),
      },
      {
        id: 'i5',
        name: 'Same',
        categoryId: 'cat-b',
        location: 'Garage',
        createdAt: day('2026-06-01'),
      },
      { id: 'i7', name: 'Same', categoryId: 'cat-a', createdAt: day('2026-06-02') },
      {
        id: 'i1',
        name: 'Zebra 50%',
        categoryId: 'cat-b',
        purchaseDate: day('2026-07-14'),
        createdAt: day('2026-06-03'),
      },
      { id: 'i2', name: 'Archived', categoryId: 'cat-a', archivedAt: new Date() },
    ],
  });
  await db.part.createMany({
    data: [
      {
        id: 'p3',
        name: 'Same',
        kind: 'BULB',
        sku: 'MPR_1500',
        createdAt: day('2026-06-02'),
      },
      {
        id: 'p2',
        name: 'Filter',
        kind: 'AIR_FILTER',
        manufacturer: 'FILTRETE',
        createdAt: day('2026-06-01'),
      },
      {
        id: 'p1',
        name: 'Same',
        kind: 'BELT',
        model: 'MPRX1500',
        createdAt: day('2026-06-01'),
      },
      { id: 'p4', name: 'Old', archivedAt: new Date() },
    ],
  });
  await db.partLink.createMany({
    data: [
      { id: 'l2', partId: 'p3', itemId: 'i1' },
      { id: 'l1', partId: 'p3', itemId: 'i9' },
      { id: 'l3', partId: 'p2', systemId: 's2' },
    ],
  });
  await db.note.createMany({
    data: [
      { id: 'n2', title: 'Filter_size', body: 'b', itemId: 'i9', updatedAt: day('2026-01-01') },
      { id: 'n1', title: 'Paint', body: 'Café', updatedAt: day('2026-01-01') },
    ],
  });
  await db.serviceRecord.createMany({
    data: [
      { id: 'r2', summary: 'Tune-up', performedOn: day('2026-03-02'), vendorId: 'v2' },
      { id: 'r1', summary: 'Repair', performedOn: day('2026-03-02') },
      { id: 'r3', summary: 'Install', performedOn: day('2026-01-01') },
    ],
  });
  await db.serviceRecordTarget.createMany({
    data: [
      { id: 't2', serviceRecordId: 'r2', itemId: 'i1' },
      { id: 't1', serviceRecordId: 'r2', itemId: 'i9' },
      { id: 't3', serviceRecordId: 'r1', systemId: 's2' },
    ],
  });
  // r4 is the newest record but last by record id, target id and insertion, so
  // only a real sort by date puts it first in the item and part histories.
  await db.serviceRecord.create({
    data: { id: 'r4', summary: 'Swap', performedOn: day('2026-05-01') },
  });
  await db.serviceRecordTarget.createMany({
    data: [
      { id: 't6', serviceRecordId: 'r2', partId: 'p3' },
      { id: 't7', serviceRecordId: 'r4', partId: 'p3' },
      { id: 't8', serviceRecordId: 'r4', itemId: 'i9' },
    ],
  });
  await db.warranty.create({
    data: { id: 'w0', provider: 'Old', startsOn: day('2020-01-01'), endsOn: day('2021-01-01') },
  });
  await db.warrantyTarget.create({ data: { id: 'wt0', warrantyId: 'w0', itemId: 'i9' } });
  await db.warranty.create({
    data: { id: 'w1', provider: 'P', startsOn: day('2025-01-01'), endsOn: day('2027-01-01') },
  });
  await db.warrantyTarget.createMany({
    data: [
      { id: 'wt2', warrantyId: 'w1', itemId: 'i1' },
      { id: 'wt1', warrantyId: 'w1', itemId: 'i9' },
    ],
  });
  await db.reminder.create({
    data: { id: 'm1', title: 'Swap filter', recurrence: { kind: 'once' }, notifyUserIds: ['u1'] },
  });
  await db.reminderTarget.createMany({
    data: [
      { id: 'mt2', reminderId: 'm1', itemId: 'i1', nextDueOn: day('2026-08-01') },
      { id: 'mt1', reminderId: 'm1', itemId: 'i9', nextDueOn: day('2026-07-14') },
    ],
  });
  await db.checklist.create({ data: { id: 'c1', name: 'Spring' } });
  await db.checklistItem.createMany({
    data: [
      { id: 'ci1', checklistId: 'c1', position: 2, title: 'Second' },
      { id: 'ci2', checklistId: 'c1', position: 1, title: 'First' },
    ],
  });
  await db.incomingEmail.create({
    data: {
      id: 'e1',
      messageId: '<e1>',
      fromAddress: 'a@example.com',
      subject: 'Invoice',
      receivedAt: day('2026-02-01'),
      headersJson: {},
      vendorId: 'v1',
    },
  });
  await db.itemVendor.create({
    data: { itemId: 'i9', vendorId: 'v2', role: 'SERVICE', contractEndsOn: day('2026-12-31') },
  });
  await db.systemVendor.create({ data: { systemId: 's2', vendorId: 'v2', role: 'INSTALLER' } });
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

describe('lists', () => {
  it('items: filters, literal search, and pages that neither repeat nor drop ties', async () => {
    const { listItems, listAllItemLocations, listOrphanItems, listAllCategories } = await import(
      '@/lib/items/queries'
    );
    expect(ids((await listItems(params())).items)).toEqual(['i5', 'i7', 'i9', 'i1']);
    expect(ids((await listItems(params({ sort: 'createdAt' }))).items)).toEqual([
      'i1',
      'i7',
      'i9',
      'i5',
    ]);
    expect(ids((await listItems(params({ filters: { archived: ['true'] } }))).items)).toContain(
      'i2',
    );
    expect(ids((await listItems(params({ filters: { category: ['hvac'] } }))).items)).toEqual([
      'i7',
      'i9',
    ]);
    expect(ids((await listItems(params({ filters: { location: ['Garage'] } }))).items)).toEqual([
      'i5',
    ]);
    // `%` is a character to look for, not a wildcard matching everything.
    expect(await listItems(params({ q: '%' }))).toMatchObject({ total: 1, items: [{ id: 'i1' }] });
    expect((await listItems(params({ q: 'zEBRA' }))).total).toBe(1);

    const pages = await Promise.all(
      [1, 2, 3, 4].map((page) => listItems(params({ page, pageSize: 1 }))),
    );
    expect(pages.flatMap((p) => ids(p.items))).toEqual(['i5', 'i7', 'i9', 'i1']);
    expect(pages[0].total).toBe(4);

    const same = pages[2].items[0];
    expect(same._count).toEqual({ warrantyTargets: 2, serviceRecordTargets: 2, itemNotes: 1 });
    expect(pages[3].items[0].purchaseDate).toEqual(day('2026-07-14'));
    expect((await listAllItemLocations()).sort()).toEqual(['Attic', 'Garage']);
    expect(ids(await listOrphanItems()).sort()).toEqual(['i1', 'i5', 'i7']);
    expect(ids(await listAllCategories())).toEqual(['cat-b', 'cat-a']);
  });

  it('parts: search across four columns, filters, paging and link order', async () => {
    const { listParts, listPartsForParent, getPart } = await import('@/lib/parts/queries');
    const all = await listParts(params());
    expect(ids(all.parts)).toEqual(['p2', 'p1', 'p3']);
    expect(all.total).toBe(3);
    expect(ids(all.parts[2].links)).toEqual(['l1', 'l2']);
    expect(ids((await listParts(params({ filters: { archived: ['true'] } }))).parts)).toEqual([
      'p4',
    ]);

    // `_` is literal: it must not match the X in MPRX1500.
    expect(ids((await listParts(params({ q: 'mpr_1500' }))).parts)).toEqual(['p3']);
    expect(ids((await listParts(params({ q: 'filtrete' }))).parts)).toEqual(['p2']);
    // Unknown kinds in the query string are ignored, not sent to Postgres.
    expect(ids((await listParts(params({ filters: { kind: ['BELT', 'no'] } }))).parts)).toEqual([
      'p1',
    ]);
    expect(ids((await listParts(params({ filters: { item: ['i1'] } }))).parts)).toEqual(['p3']);
    expect(ids((await listParts(params({ filters: { system: ['s2'] } }))).parts)).toEqual(['p2']);
    expect(ids((await listParts(params({ page: 2, pageSize: 2 }))).parts)).toEqual(['p3']);
    expect(ids((await listParts(params({ sort: 'createdAt' }))).parts)).toEqual(['p3', 'p1', 'p2']);

    expect(await listPartsForParent({ itemId: 'i9' })).toHaveLength(1);
    const part = await getPart('p3');
    expect(part?.links).toHaveLength(2);
    expect(part?.serviceRecordTargets.map((t) => t.serviceRecord.id)).toEqual(['r4', 'r2']);
    expect(await getPart('missing')).toBeNull();
  });

  it('vendors: tags, kinds and quotes', async () => {
    const { listVendors, getVendor, getVendorWithLinks, listAllVendors } = await import(
      '@/lib/vendors/queries'
    );
    expect(ids((await listVendors(params())).vendors)).toEqual(['v1', 'v2']);
    expect(ids((await listVendors(params({ filters: { tag: ["we'ird"] } }))).vendors)).toEqual([
      'v2',
    ]);
    expect(ids((await listVendors(params({ filters: { kind: ['plumbing'] } }))).vendors)).toEqual([
      'v1',
    ]);
    expect((await listVendors(params({ q: "o'b" }))).total).toBe(1);
    expect(ids(await listAllVendors())).toEqual(['v1', 'v2']);

    const vendor = await getVendor('v2');
    expect(vendor?.tags).toEqual(["we'ird", 'x,y']);
    expect(ids(vendor?.serviceRecords[0].targets ?? [])).toEqual(['t1', 't2', 't6']);
    const links = await getVendorWithLinks('v2');
    expect([links?.itemLinks.length, links?.systemLinks.length]).toEqual([1, 1]);
    expect(await getVendorWithLinks('missing')).toBeNull();
  });

  it('notes and service records: ties, date range and target order', async () => {
    const { listNotes, getNote } = await import('@/lib/notes/queries');
    const { listServiceRecords, getServiceRecord, getServiceRecordsForSystem } = await import(
      '@/lib/service-records/queries'
    );
    expect(ids((await listNotes(params())).notes)).toEqual(['n1', 'n2']);
    expect(ids((await listNotes(params({ q: '_' }))).notes)).toEqual(['n2']);
    expect(ids((await listNotes(params({ filters: { itemId: ['i9'] } }))).notes)).toEqual(['n2']);
    expect((await getNote('n2'))?.title).toBe('Filter_size');

    const all = await listServiceRecords(params());
    expect(ids(all.records)).toEqual(['r4', 'r1', 'r2', 'r3']);
    expect(ids(all.records[2].targets)).toEqual(['t1', 't2', 't6']);
    // Both ends of the range are inclusive days.
    const march = { from: ['2026-03-02'], to: ['2026-03-02'] };
    expect(ids((await listServiceRecords(params({ filters: march }))).records)).toEqual([
      'r1',
      'r2',
    ]);
    expect(
      ids((await listServiceRecords(params({ filters: { vendorId: ['v2'] } }))).records),
    ).toEqual(['r2']);
    expect(
      ids((await listServiceRecords(params({ filters: { itemId: ['i1'] } }))).records),
    ).toEqual(['r2']);
    expect(ids((await getServiceRecord('r2'))?.targets ?? [])).toEqual(['t1', 't2', 't6']);
    // Directly targeted, and through an item that belongs to the system.
    expect(ids(await getServiceRecordsForSystem('s2'))).toEqual(['r4', 'r1', 'r2']);
  });
});

describe('detail pages and widgets', () => {
  it('item: nested warranties, records, vendors and reminders', async () => {
    const { getItem } = await import('@/lib/items/queries');
    const item = await getItem('i9');
    expect(item?.system?.name).toBe('Furnace system');
    expect(ids(item?.warranties[0].targets ?? [])).toEqual(['wt1', 'wt2']);
    expect(ids(item?.warranties ?? [])).toEqual(['w1', 'w0']);
    expect(ids(item?.serviceRecords ?? [])).toEqual(['r4', 'r2']);
    expect(item?.serviceRecords[0].performedOn).toEqual(day('2026-05-01'));
    expect(item?.itemVendors[0].contractEndsOn).toEqual(day('2026-12-31'));
    expect(item?.reminders).toEqual([
      { id: 'm1', title: 'Swap filter', active: true, nextDueOn: day('2026-07-14') },
    ]);
    expect(await getItem('missing')).toBeNull();
  });

  it('reminders: earliest due date and target order', async () => {
    const { getReminder, listRemindersForItem, getRemindersForSystem } = await import(
      '@/lib/reminders/queries'
    );
    const reminder = await getReminder('m1');
    expect(ids(reminder?.targets ?? [])).toEqual(['mt1', 'mt2']);
    for (const rows of [await listRemindersForItem('i1'), await getRemindersForSystem('s2')]) {
      expect(rows).toMatchObject([{ id: 'm1', nextDueOn: day('2026-07-14') }]);
    }
  });

  it('systems, warranties, inbox, calendar, dashboard and settings', async () => {
    const systems = await import('@/lib/systems/queries');
    expect(ids(await systems.listSystems())).toEqual(['s2']);
    expect(ids(await systems.listSystemsForPicker())).toEqual(['s2']);
    expect(ids((await systems.listSystemsWithItemsForPicker())[0].items)).toEqual(['i9']);
    expect((await systems.getSystem('s2'))?.installDate).toEqual(day('2019-10-08'));

    const warranties = await import('@/lib/warranties/queries');
    expect(ids((await warranties.getWarranty('w1'))?.targets ?? [])).toEqual(['wt1', 'wt2']);
    expect(ids(await warranties.getWarrantiesForSystem('s2'))).toEqual(['w1', 'w0']);

    const inbox = await import('@/lib/incoming-email/queries');
    expect((await inbox.getInboxEmail('e1'))?.vendor).toEqual({ id: 'v1', name: 'Acme' });
    const picker = await inbox.loadLinkPickerOptions();
    expect(ids(picker.vendors)).toEqual(['v1', 'v2']);

    const { listCalendarEventsInRange } = await import('@/lib/calendar/queries');
    // Half-open: Mar 2 is in, Aug 1 is out.
    const events = await listCalendarEventsInRange({
      start: day('2026-03-02'),
      end: day('2026-08-01'),
    });
    expect(ids(events).sort()).toEqual(['m1', 'r1', 'r2', 'r4']);

    const { quickStats } = await import('@/lib/dashboard/queries');
    expect(Object.values(await quickStats('UTC')).slice(0, 2)).toEqual([4, 2]);

    const { getCurrentUserSettings } = await import('@/lib/notifications/queries');
    expect(await getCurrentUserSettings()).toMatchObject({ id: 'u1', icsToken: 'ics' });
  });
});

it('search documents take their main item, and name order, from the first link', async () => {
  const { buildDocument } = await import('@/lib/search/document');
  expect(await buildDocument('service', 'r2')).toMatchObject({
    itemId: 'i9',
    itemName: 'Same Zebra 50% Same',
  });
  expect(await buildDocument('reminder', 'm1')).toMatchObject({ itemId: 'i9' });
  expect(await buildDocument('part', 'p3')).toMatchObject({ itemId: 'i9' });
  const checklist = JSON.stringify(await buildDocument('checklist', 'c1'));
  expect(checklist.indexOf('First')).toBeLessThan(checklist.indexOf('Second'));
  expect(await buildDocument('note', 'missing')).toBeNull();
});
