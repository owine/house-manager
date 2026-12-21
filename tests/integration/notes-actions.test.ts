import { revalidatePath } from 'next/cache';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { enqueueEmbed } from '@/lib/embedding/enqueue';
import { enqueueSearchIndex } from '@/lib/search/client';
import { signInAs } from './ai/_mock-auth';
import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

// Action-level coverage for lib/notes/actions.ts. The Prisma-only CRUD tests
// stay in notes.test.ts.
//
// Every update below sends `tags` explicitly: updateNoteSchema is
// createNoteSchema.partial(), and `.partial()` keeps `.default([])`, so a patch
// that omits tags would reset them (see CLAUDE.md). The form always sends every
// field, so these tests do too rather than pin that trap as behaviour.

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
let actions: typeof import('@/lib/notes/actions');
let itemA: string;
let itemB: string;

beforeAll(async () => {
  ctx = await setupIntegration();
  actions = await import('@/lib/notes/actions');
  const cat = await ctx.prisma.category.upsert({
    where: { slug: 'notes-actions' },
    create: { slug: 'notes-actions', name: 'NotesActions', sortOrder: 95 },
    update: {},
  });
  itemA = (await ctx.prisma.item.create({ data: { name: 'Water heater', categoryId: cat.id } })).id;
  itemB = (await ctx.prisma.item.create({ data: { name: 'Furnace', categoryId: cat.id } })).id;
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
  await ctx.prisma.attachment.deleteMany();
  await ctx.prisma.note.deleteMany();
});

function revalidated(): string[] {
  return vi.mocked(revalidatePath).mock.calls.map(([p]) => p);
}

describe('createNote', () => {
  it('returns Unauthorized with no session and writes nothing', async () => {
    signInAs(null);
    const r = await actions.createNote({ title: 'T', body: 'B' });
    expect(r).toEqual({ ok: false, formError: 'Unauthorized' });
    expect(await ctx.prisma.note.count()).toBe(0);
  });

  it('returns field errors for a missing title and body', async () => {
    const r = await actions.createNote({ title: '', body: '' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.fieldErrors?.title).toEqual(['Title is required']);
    expect(r.fieldErrors?.body).toEqual(['Body is required']);
    expect(await ctx.prisma.note.count()).toBe(0);
  });

  it('rejects an itemId that does not exist', async () => {
    const r = await actions.createNote({ title: 'T', body: 'B', itemId: 'no-such-item' });
    expect(r).toEqual({ ok: false, formError: 'Item not found' });
    expect(await ctx.prisma.note.count()).toBe(0);
    expect(enqueueSearchIndex).not.toHaveBeenCalled();
  });

  it('creates a freestanding note and enqueues search + embedding', async () => {
    const r = await actions.createNote({ title: 'Paint colours', body: 'SW 7015', tags: ['x'] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const note = await ctx.prisma.note.findUniqueOrThrow({ where: { id: r.data.id } });
    expect(note).toMatchObject({ title: 'Paint colours', body: 'SW 7015', tags: ['x'] });
    expect(note.itemId).toBeNull();
    expect(enqueueSearchIndex).toHaveBeenCalledWith('note', note.id, 'upsert');
    expect(enqueueEmbed).toHaveBeenCalledWith('NOTE', note.id);
    expect(revalidated().sort()).toEqual(['/dashboard', '/notes']);
  });

  it('creates a note on an item and revalidates that item', async () => {
    const r = await actions.createNote({ title: 'Anode', body: 'Check yearly', itemId: itemA });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const note = await ctx.prisma.note.findUniqueOrThrow({ where: { id: r.data.id } });
    expect(note.itemId).toBe(itemA);
    expect(revalidated()).toContain(`/items/${itemA}`);
  });
});

describe('updateNote', () => {
  async function seedNote(itemId: string | null = null) {
    return ctx.prisma.note.create({ data: { title: 'Old', body: 'Old body', itemId } });
  }

  it('returns Unauthorized with no session and keeps the note', async () => {
    const n = await seedNote();
    signInAs(null);
    const r = await actions.updateNote({ id: n.id, title: 'New', tags: [] });
    expect(r).toEqual({ ok: false, formError: 'Unauthorized' });
    expect((await ctx.prisma.note.findUniqueOrThrow({ where: { id: n.id } })).title).toBe('Old');
  });

  it('returns field errors without an id or with an empty title', async () => {
    const noId = await actions.updateNote({ title: 'New' });
    expect(noId.ok).toBe(false);
    if (noId.ok) return;
    expect(noId.fieldErrors?.id).toBeDefined();

    const n = await seedNote();
    const blank = await actions.updateNote({ id: n.id, title: '' });
    expect(blank.ok).toBe(false);
    if (blank.ok) return;
    expect(blank.fieldErrors?.title).toEqual(['Title is required']);
  });

  it('returns not-found for an unknown id', async () => {
    const r = await actions.updateNote({ id: 'no-such-note', title: 'New', tags: [] });
    expect(r).toEqual({ ok: false, formError: 'Note not found' });
  });

  it('rejects moving the note to an item that does not exist', async () => {
    const n = await seedNote(itemA);
    const r = await actions.updateNote({ id: n.id, itemId: 'no-such-item', tags: [] });
    expect(r).toEqual({ ok: false, formError: 'Item not found' });
    expect((await ctx.prisma.note.findUniqueOrThrow({ where: { id: n.id } })).itemId).toBe(itemA);
  });

  it('updates fields and leaves the item alone when itemId is not sent', async () => {
    const n = await seedNote(itemA);
    const r = await actions.updateNote({ id: n.id, title: 'New', body: 'New body', tags: ['t'] });
    expect(r).toEqual({ ok: true, data: { id: n.id } });
    const after = await ctx.prisma.note.findUniqueOrThrow({ where: { id: n.id } });
    expect(after).toMatchObject({ title: 'New', body: 'New body', tags: ['t'], itemId: itemA });
    expect(enqueueSearchIndex).toHaveBeenCalledWith('note', n.id, 'upsert');
    expect(enqueueEmbed).toHaveBeenCalledWith('NOTE', n.id);
    expect(revalidated().sort()).toEqual(
      ['/dashboard', '/notes', `/notes/${n.id}`, `/items/${itemA}`].sort(),
    );
  });

  it('moves the note between items and revalidates both', async () => {
    const n = await seedNote(itemA);
    const r = await actions.updateNote({ id: n.id, itemId: itemB, tags: [] });
    expect(r.ok).toBe(true);
    expect((await ctx.prisma.note.findUniqueOrThrow({ where: { id: n.id } })).itemId).toBe(itemB);
    expect(revalidated()).toEqual(expect.arrayContaining([`/items/${itemA}`, `/items/${itemB}`]));
  });

  it('detaches the note when itemId is sent as undefined (what the form sends)', async () => {
    const n = await seedNote(itemA);
    const r = await actions.updateNote({ id: n.id, itemId: undefined, tags: [] });
    expect(r.ok).toBe(true);
    expect((await ctx.prisma.note.findUniqueOrThrow({ where: { id: n.id } })).itemId).toBeNull();
    // The old item's page lost a note, so it is revalidated too.
    expect(revalidated()).toContain(`/items/${itemA}`);
  });
});

describe('deleteNote', () => {
  it('returns Unauthorized with no session and keeps the note', async () => {
    const n = await ctx.prisma.note.create({ data: { title: 'T', body: 'B' } });
    signInAs(null);
    expect(await actions.deleteNote(n.id)).toEqual({ ok: false, formError: 'Unauthorized' });
    expect(await ctx.prisma.note.count()).toBe(1);
  });

  it('returns not-found for an unknown id', async () => {
    expect(await actions.deleteNote('no-such-note')).toEqual({
      ok: false,
      formError: 'Note not found',
    });
    expect(enqueueSearchIndex).not.toHaveBeenCalled();
  });

  it('deletes the note, de-indexes it and tombstones its attachments’ embeddings', async () => {
    const n = await ctx.prisma.note.create({ data: { title: 'T', body: 'B', itemId: itemA } });
    const a = await ctx.prisma.attachment.create({
      data: { noteId: n.id, uploadedById: 'u1', externalUrl: 'https://example.com/a' },
    });

    expect(await actions.deleteNote(n.id)).toEqual({ ok: true, data: undefined });

    expect(await ctx.prisma.note.count()).toBe(0);
    expect(await ctx.prisma.attachment.count()).toBe(0);
    expect(enqueueSearchIndex).toHaveBeenCalledWith('note', n.id, 'delete');
    expect(enqueueEmbed).toHaveBeenCalledWith('NOTE', n.id);
    expect(enqueueEmbed).toHaveBeenCalledWith('ATTACHMENT', a.id);
    expect(revalidated().sort()).toEqual(['/dashboard', '/notes', `/items/${itemA}`].sort());
  });

  it('deletes a freestanding note without revalidating any item page', async () => {
    const n = await ctx.prisma.note.create({ data: { title: 'T', body: 'B' } });
    expect((await actions.deleteNote(n.id)).ok).toBe(true);
    expect(revalidated().some((p) => p.startsWith('/items/'))).toBe(false);
  });
});
