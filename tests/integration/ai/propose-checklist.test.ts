import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fixture from '@/tests/fixtures/suggest/checklist-spring.json';
import { type IntegrationContext, setupIntegration, teardownIntegration } from '../helpers';
import { getLastCall, mockParse, resetMock } from './_mock-ai-client';
import { signInAs } from './_mock-auth';

vi.mock('@/lib/auth', async () => {
  const { currentUserId } = await import('./_mock-auth');
  return {
    auth: vi.fn(async () => {
      const id = currentUserId();
      return id ? { user: { id } } : null;
    }),
  };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/ai/client', async () => {
  const { mockParseFn } = await import('./_mock-ai-client');
  return {
    getAnthropic: vi.fn(() => ({ messages: { parse: mockParseFn } })),
    ANTHROPIC_MODEL: 'claude-haiku-5-5',
    ANTHROPIC_EFFORT: 'medium',
    ANTHROPIC_MAX_TOKENS: 8192,
  };
});

describe('proposeChecklist', () => {
  let ctx: IntegrationContext;
  let proposeChecklist: typeof import('@/lib/ai/suggest/checklist').proposeChecklist;

  beforeAll(async () => {
    ctx = await setupIntegration();
    ({ proposeChecklist } = await import('@/lib/ai/suggest/checklist'));
  }, 60_000);

  afterAll(async () => {
    await teardownIntegration(ctx);
  });

  beforeEach(async () => {
    resetMock();
    await ctx.prisma.aISuggestionLog.deleteMany();
    await ctx.prisma.checklistItem.deleteMany();
    await ctx.prisma.checklist.deleteMany();
    await ctx.prisma.session.deleteMany();
    await ctx.prisma.account.deleteMany();
    await ctx.prisma.user.deleteMany();
    signInAs(null);
  });

  it('seasonal mode produces a checklist', async () => {
    const u = await ctx.prisma.user.create({ data: { email: 'cs@x', name: 'C' } });
    signInAs(u.id);
    mockParse(fixture);
    const r = await proposeChecklist({ mode: 'seasonal' });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error();
    expect(r.data.name).toBe('Spring 2026 Maintenance');
    expect(r.data.items.length).toBeGreaterThan(0);
  });

  it('freeform mode passes the user prompt through', async () => {
    const u = await ctx.prisma.user.create({ data: { email: 'cf@x', name: 'C' } });
    signInAs(u.id);
    mockParse(fixture);
    await proposeChecklist({ mode: 'freeform', freeFormPrompt: 'Pre-vacation checklist' });
    const args = getLastCall() as { messages: { content: string }[] };
    expect(args.messages[0].content).toContain('Pre-vacation checklist');
  });

  it('trims an over-long checklist to 20 rows and logs the full response', async () => {
    const u = await ctx.prisma.user.create({ data: { email: 'cl@x', name: 'C' } });
    signInAs(u.id);
    const items = Array.from({ length: 25 }, (_, i) => ({
      title: `Task ${i}`,
      itemId: null,
      rationale: 'r',
    }));
    mockParse({ ...fixture, parsed_output: { name: 'Big list', items } });
    const r = await proposeChecklist({ mode: 'freeform', freeFormPrompt: 'give me 30 items' });
    if (!r.ok) throw new Error(r.formError);
    expect(r.data.items).toEqual(items.slice(0, 20));
    const log = await ctx.prisma.aISuggestionLog.findFirstOrThrow({ where: { userId: u.id } });
    expect((log.response as { items: unknown[] }).items).toHaveLength(25);
  });

  it('append mode references the existing checklist by name', async () => {
    const u = await ctx.prisma.user.create({ data: { email: 'ca@x', name: 'C' } });
    signInAs(u.id);
    const existing = await ctx.prisma.checklist.create({ data: { name: 'Quarterly HVAC' } });
    mockParse(fixture);
    await proposeChecklist({ mode: 'append', forChecklistId: existing.id });
    const args = getLastCall() as { messages: { content: string }[] };
    expect(args.messages[0].content).toContain('Quarterly HVAC');
  });

  it('append mode rejects unknown checklist id', async () => {
    const u = await ctx.prisma.user.create({ data: { email: 'cau@x', name: 'C' } });
    signInAs(u.id);
    const r = await proposeChecklist({ mode: 'append', forChecklistId: 'cuid-nope' });
    expect(r.ok).toBe(false);
  });

  it('rejects malformed input via Zod', async () => {
    const u = await ctx.prisma.user.create({ data: { email: 'ci@x', name: 'C' } });
    signInAs(u.id);
    const r = await proposeChecklist({ mode: 'seasonal-ish' }); // unknown mode — Zod catches at runtime
    expect(r.ok).toBe(false);
  });

  describe('seasonal mode reads the season and year off the house day', () => {
    const promptAt = async (now: string, body: Record<string, unknown> = { mode: 'seasonal' }) => {
      vi.setSystemTime(new Date(now));
      const u = await ctx.prisma.user.create({ data: { email: `s${now}@x`, name: 'S' } });
      signInAs(u.id);
      mockParse(fixture);
      const r = await proposeChecklist(body);
      expect(r.ok).toBe(true);
      return (getLastCall() as { messages: { content: string }[] }).messages[0].content;
    };

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      await ctx.prisma.houseProfile.deleteMany();
      await ctx.prisma.houseProfile.create({ data: { timezone: 'America/Chicago' } });
    });
    afterEach(async () => {
      vi.useRealTimers();
      await ctx.prisma.houseProfile.deleteMany();
    });

    it('7pm on Nov 30 in Chicago is still fall, though it is Dec 1 in UTC', async () => {
      const content = await promptAt('2026-12-01T01:00:00Z');
      expect(content).toContain('Generate a fall maintenance checklist');
      expect(content).toContain('"Fall 2026 Maintenance"');
    });

    it('7pm on Dec 31 in Chicago is still 2026, though it is 2027 in UTC', async () => {
      expect(await promptAt('2027-01-01T01:00:00Z')).toContain('"Winter 2026 Maintenance"');
    });

    it('ignores a season sent by the client (from its own clock)', async () => {
      const content = await promptAt('2026-07-01T17:00:00Z', {
        mode: 'seasonal',
        season: 'winter',
      });
      expect(content).toContain('Generate a summer maintenance checklist');
    });
  });
});
