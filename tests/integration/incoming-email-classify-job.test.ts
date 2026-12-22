import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type IntegrationContext,
  setupIntegration,
  teardownIntegration,
  todayCal,
} from './helpers';

let filesDir = '';
vi.mock('@/lib/env', () => ({
  getEnv: vi.fn(() => ({ FILES_DIR: filesDir })),
}));

// Mock the Anthropic client at the boundary so the tests run offline. The
// mock response is swappable per-test (a parsed_output object, or a function
// that throws to exercise the heuristic fallback).
const sentMessages: Array<{ system: unknown; messages: unknown }> = [];
type MockResp = { parsed_output: unknown; usage?: Record<string, number> } | (() => never);
let mockResponse: MockResp;
// Runs inside the mocked model call, before it returns: what a member does
// while the classifier is waiting on Anthropic.
let duringModelCall: (() => Promise<void>) | null = null;

function happyPath(): MockResp {
  return {
    parsed_output: {
      kind: 'INVOICE',
      vendorId: null,
      targetItemId: null,
      targetSystemId: null,
      confidence: 'high',
      summary: 'Spring HVAC tune-up',
      cost: 185.0,
      performedOn: '2026-04-15',
      scope: 'Replaced air filter on heat pump. Cleaned condenser coils.',
      rationale: 'Subject + body clearly identify vendor and kind.',
    },
    usage: { input_tokens: 100, output_tokens: 50 },
  };
}

vi.mock('@/lib/ai/client', () => ({
  ANTHROPIC_MODEL: 'claude-haiku-5-5',
  ANTHROPIC_EFFORT: 'medium',
  ANTHROPIC_MAX_TOKENS: 8192,
  getAnthropic: () => ({
    messages: {
      parse: vi.fn(async (input: { system: unknown; messages: unknown }) => {
        sentMessages.push(input);
        if (duringModelCall) await duringModelCall();
        if (typeof mockResponse === 'function') return (mockResponse as () => never)();
        return mockResponse;
      }),
    },
  }),
}));

// What reaches pg-boss from the job's post-commit side effects.
const enqueued: Array<{ queue: string; data: unknown }> = [];
vi.mock('@/lib/queue', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/queue')>();
  return {
    ...orig,
    getBoss: vi.fn(async () => ({
      send: vi.fn(async (queue: string, data: unknown) => {
        enqueued.push({ queue, data });
        return 'fake-job-id';
      }),
    })),
  };
});

const sentryCaptured: unknown[] = [];
vi.mock('@sentry/node', () => ({
  captureException: vi.fn((e: unknown) => {
    sentryCaptured.push(e);
  }),
}));

let ctx: IntegrationContext;
let handle: typeof import('@/worker/jobs/classify-incoming-email').handleClassifyIncomingEmail;
let categoryId: string;

// ForwardEmail's mailauth results as ingest stores them (`{ dkim, spf, dmarc }`).
// See lib/incoming-email/auth-results.ts for the shape.
const DMARC_PASS: Prisma.InputJsonValue = {
  dkim: null,
  spf: null,
  dmarc: {
    status: { result: 'pass', comment: 'p=REJECT' },
    domain: 'acme.example',
    policy: 'reject',
  },
};
const DMARC_FAIL: Prisma.InputJsonValue = {
  dkim: null,
  spf: null,
  dmarc: { status: { result: 'fail', comment: 'p=NONE' }, domain: 'acme.example', policy: 'none' },
};

async function makeEmail(args: {
  messageId: string;
  fromAddress?: string;
  fromName?: string;
  subject: string;
  bodyText?: string;
  /**
   * Stored authResultsJson. Defaults to a DMARC pass so the pre-existing
   * auto-stub tests keep exercising the path they were written for; `null`
   * stores no auth results at all.
   */
  authResults?: Prisma.InputJsonValue | null;
}) {
  return ctx.prisma.incomingEmail.create({
    data: {
      messageId: args.messageId,
      fromAddress: args.fromAddress ?? 'billing@acme.example',
      fromName: args.fromName ?? 'Acme HVAC',
      subject: args.subject,
      bodyText: args.bodyText ?? null,
      receivedAt: new Date('2026-05-08T12:00:00Z'),
      headersJson: {},
      ...(args.authResults === null ? {} : { authResultsJson: args.authResults ?? DMARC_PASS }),
    },
  });
}

beforeAll(async () => {
  ctx = await setupIntegration();
  filesDir = mkdtempSync(join(tmpdir(), 'classify-test-'));
  const mod = await import('@/worker/jobs/classify-incoming-email');
  handle = mod.handleClassifyIncomingEmail;
  const cat = await ctx.prisma.category.upsert({
    where: { slug: 'hvac' },
    create: { slug: 'hvac', name: 'HVAC', sortOrder: 1 },
    update: {},
  });
  categoryId = cat.id;
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

beforeEach(async () => {
  sentMessages.length = 0;
  sentryCaptured.length = 0;
  enqueued.length = 0;
  duringModelCall = null;
  await ctx.prisma.serviceRecordTarget.deleteMany();
  await ctx.prisma.serviceRecord.deleteMany();
  await ctx.prisma.incomingEmailTarget.deleteMany();
  await ctx.prisma.attachment.deleteMany();
  await ctx.prisma.incomingEmail.deleteMany();
  await ctx.prisma.aISuggestionLog.deleteMany();
  await ctx.prisma.item.deleteMany();
  await ctx.prisma.system.deleteMany();
  await ctx.prisma.vendor.deleteMany();
  await ctx.prisma.user.deleteMany();
  await ctx.prisma.user.create({ data: { id: 'u1', email: 'u1@example.com', name: 'U1' } });
  mockResponse = happyPath();
});

describe('handleClassifyIncomingEmail (AI-driven)', () => {
  it('high-confidence INVOICE w/ vendor+item match → classify, log, auto-stub', async () => {
    const v = await ctx.prisma.vendor.create({
      data: { name: 'Acme HVAC', email: 'billing@acme.example' },
    });
    const item = await ctx.prisma.item.create({ data: { name: 'Heat Pump', categoryId } });
    mockResponse = {
      parsed_output: {
        kind: 'INVOICE',
        vendorId: v.id,
        targetItemId: item.id,
        targetSystemId: null,
        confidence: 'high',
        summary: 'Heat pump spring tune-up',
        cost: 185.0,
        performedOn: '2026-04-15',
        scope: 'Replaced air filter; cleaned coils.',
        rationale: 'Clear invoice from known vendor.',
      },
      usage: { input_tokens: 100, output_tokens: 50 },
    };
    const e = await makeEmail({
      messageId: '<inv1@a>',
      subject: 'Invoice #5512 for Heat Pump service',
      bodyText: 'Amount due $185.',
    });

    await handle([{ data: { id: e.id } }]);

    const after = await ctx.prisma.incomingEmail.findUnique({
      where: { id: e.id },
      include: { targets: true, createdServiceRecord: { include: { targets: true } } },
    });
    expect(after?.kind).toBe('INVOICE');
    expect(after?.vendorId).toBe(v.id);
    expect(after?.targets).toHaveLength(1);
    expect(after?.targets[0].itemId).toBe(item.id);
    // Auto-stub fired, so the row is graduated to LINKED rather than left in
    // the Untriaged tab. Rows that classify but DON'T auto-stub stay AUTO_LINKED.
    expect(after?.state).toBe('LINKED');
    expect(after?.aiExtractedSummary).toBe('Heat pump spring tune-up');
    expect(after?.aiExtractedCost?.toString()).toBe('185');
    expect(after?.aiExtractedPerformedOn?.toISOString()).toBe('2026-04-15T00:00:00.000Z');
    expect(after?.aiExtractedScope).toContain('air filter');
    expect(after?.aiExtractedAt).not.toBeNull();

    expect(after?.createdServiceRecord).not.toBeNull();
    expect(after?.createdServiceRecord?.summary).toBe('Heat pump spring tune-up');
    expect(after?.createdServiceRecord?.notes).toBe('Replaced air filter; cleaned coils.');
    expect(after?.createdServiceRecord?.vendorId).toBe(v.id);
    expect(after?.createdServiceRecord?.performedOn.toISOString()).toBe('2026-04-15T00:00:00.000Z');
    expect(after?.createdServiceRecord?.targets).toHaveLength(1);
    expect(after?.createdServiceRecord?.targets[0].itemId).toBe(item.id);

    const logs = await ctx.prisma.aISuggestionLog.findMany({
      where: { kind: 'incoming-email-classify' },
    });
    expect(logs).toHaveLength(1);
    expect(logs[0].errorReason).toBeNull();
    expect(logs[0].inputTokens).toBe(100);
  });

  // The auto-stub path is a second implementation of what the "Create service
  // record" button does (`createServiceRecordFromEmail`). Both must link the
  // email's attachments onto the new record and graduate the row out of the
  // inbox — a drafted record with no invoice PDF, sitting forever in the
  // Untriaged tab, is what shipped for the first three months.
  it('auto-stub links the email attachments to the draft and clears the inbox row', async () => {
    const v = await ctx.prisma.vendor.create({
      data: { name: 'Acme HVAC', email: 'billing@acme.example' },
    });
    const item = await ctx.prisma.item.create({ data: { name: 'Heat Pump', categoryId } });
    mockResponse = {
      parsed_output: {
        kind: 'INVOICE',
        vendorId: v.id,
        targetItemId: item.id,
        targetSystemId: null,
        confidence: 'high',
        summary: 'Heat pump spring tune-up',
        cost: 185.0,
        performedOn: '2026-04-15',
        scope: 'Replaced air filter; cleaned coils.',
        rationale: 'Clear invoice from known vendor.',
      },
      usage: {},
    };
    const e = await makeEmail({
      messageId: '<inv-att@a>',
      subject: 'Invoice #5512 for Heat Pump service',
      bodyText: 'Amount due $185.',
    });
    // One PDF (read off disk by the classifier) and one image, to prove every
    // attachment follows, not just the ones the classifier happened to open.
    const pdfDir = join(filesDir, 'pdfs', e.id);
    mkdirSync(pdfDir, { recursive: true });
    const pdfPath = join('pdfs', e.id, 'invoice.pdf');
    writeFileSync(join(filesDir, pdfPath), Buffer.from('%PDF-1.4 fake'));
    await ctx.prisma.attachment.createMany({
      data: [
        {
          incomingEmailId: e.id,
          filename: 'invoice.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 13,
          storagePath: pdfPath,
          uploadedById: 'u1',
        },
        {
          incomingEmailId: e.id,
          filename: 'site-photo.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 4,
          storagePath: 'imgs/site-photo.jpg',
          uploadedById: 'u1',
        },
      ],
    });

    await handle([{ data: { id: e.id } }]);

    const after = await ctx.prisma.incomingEmail.findUnique({
      where: { id: e.id },
      select: { state: true, createdServiceRecordId: true },
    });
    const srId = after?.createdServiceRecordId;
    expect(srId).toBeTruthy();

    // Both attachments now hang off the service record as well as the email —
    // multi-parent, no file copy.
    const attachments = await ctx.prisma.attachment.findMany({
      where: { incomingEmailId: e.id },
      orderBy: { filename: 'asc' },
      select: { filename: true, serviceRecordId: true },
    });
    expect(attachments.map((a) => a.serviceRecordId)).toEqual([srId, srId]);
    // And both are queued for text extraction, so Ask can see them.
    const ids = await ctx.prisma.attachment.findMany({
      where: { incomingEmailId: e.id },
      select: { id: true },
    });
    const extractJobs = enqueued
      .filter((j) => j.queue === 'attachment.extract-text')
      .map((j) => (j.data as { attachmentId: string }).attachmentId);
    expect(extractJobs.sort()).toEqual(ids.map((a) => a.id).sort());

    // Drafting the record graduates the row: LINKED drops out of the Untriaged
    // tab and the sidebar badge.
    expect(after?.state).toBe('LINKED');
    const untriaged = await ctx.prisma.incomingEmail.count({
      where: { archivedAt: null, state: { in: ['UNTRIAGED', 'AUTO_LINKED'] } },
    });
    expect(untriaged).toBe(0);
  });

  it('medium confidence → classify + aiExtracted set, but NO auto-stub', async () => {
    const v = await ctx.prisma.vendor.create({
      data: { name: 'Acme HVAC', email: 'billing@acme.example' },
    });
    const item = await ctx.prisma.item.create({ data: { name: 'Heat Pump', categoryId } });
    mockResponse = {
      parsed_output: {
        kind: 'INVOICE',
        vendorId: v.id,
        targetItemId: item.id,
        targetSystemId: null,
        confidence: 'medium',
        summary: 'Heat pump service',
        cost: 185.0,
        performedOn: '2026-04-15',
        scope: 'Some work.',
        rationale: 'Vendor inferred.',
      },
      usage: { input_tokens: 10, output_tokens: 5 },
    };
    const e = await makeEmail({ messageId: '<med@a>', subject: 'Invoice for Heat Pump' });

    await handle([{ data: { id: e.id } }]);

    const after = await ctx.prisma.incomingEmail.findUnique({
      where: { id: e.id },
      include: { targets: true },
    });
    expect(after?.kind).toBe('INVOICE');
    expect(after?.vendorId).toBe(v.id);
    expect(after?.targets[0].itemId).toBe(item.id);
    expect(after?.aiExtractedSummary).toBe('Heat pump service');
    expect(after?.aiExtractedAt).not.toBeNull();
    expect(after?.createdServiceRecordId).toBeNull();
    const srCount = await ctx.prisma.serviceRecord.count();
    expect(srCount).toBe(0);
  });

  it('an impossible performedOn is stored as null, not rolled into the next month', async () => {
    // new Date('2026-02-30T00:00:00Z') is a valid Date: Mar 2.
    mockResponse = {
      parsed_output: {
        kind: 'INVOICE',
        vendorId: null,
        targetItemId: null,
        targetSystemId: null,
        confidence: 'medium',
        summary: 'Service',
        cost: null,
        performedOn: '2026-02-30',
        scope: null,
        rationale: 'Date misread.',
      },
      usage: { input_tokens: 10, output_tokens: 5 },
    };
    const e = await makeEmail({ messageId: '<feb30@a>', subject: 'Invoice' });

    await handle([{ data: { id: e.id } }]);

    const after = await ctx.prisma.incomingEmail.findUnique({ where: { id: e.id } });
    expect(after?.aiExtractedAt).not.toBeNull();
    expect(after?.aiExtractedPerformedOn).toBeNull();
  });

  it('hallucinated vendorId → persisted null, no auto-stub', async () => {
    const item = await ctx.prisma.item.create({ data: { name: 'Heat Pump', categoryId } });
    mockResponse = {
      parsed_output: {
        kind: 'TICKET',
        vendorId: 'vendor-that-does-not-exist',
        targetItemId: item.id,
        targetSystemId: null,
        confidence: 'high',
        summary: 'work',
        cost: null,
        performedOn: null,
        scope: 'did work',
        rationale: 'hallucinated vendor',
      },
      usage: { input_tokens: 10, output_tokens: 5 },
    };
    const e = await makeEmail({ messageId: '<hall@a>', subject: 'Service report — Heat Pump' });

    await handle([{ data: { id: e.id } }]);

    const after = await ctx.prisma.incomingEmail.findUnique({
      where: { id: e.id },
      include: { targets: true },
    });
    expect(after?.kind).toBe('TICKET');
    expect(after?.vendorId).toBeNull();
    expect(after?.targets[0].itemId).toBe(item.id);
    // No vendor → shouldAutoStub false.
    expect(after?.createdServiceRecordId).toBeNull();
    const srCount = await ctx.prisma.serviceRecord.count();
    expect(srCount).toBe(0);
  });

  it('AI throws → heuristic fallback runs + error log written + no crash', async () => {
    const v = await ctx.prisma.vendor.create({
      data: { name: 'Acme HVAC', email: 'dispatch@acme.example' },
    });
    const item = await ctx.prisma.item.create({ data: { name: 'Heat Pump', categoryId } });
    mockResponse = () => {
      throw Object.assign(new Error('rate limited'), { status: 429 });
    };
    // Seed so the heuristic CAN match: vendor email = sender, subject has
    // "service ticket" + item name in body.
    const e = await makeEmail({
      messageId: '<fallback@a>',
      fromAddress: 'dispatch@acme.example',
      subject: 'Service ticket — visit complete',
      bodyText: 'Performed maintenance on the Heat Pump today.',
    });

    await expect(handle([{ data: { id: e.id } }])).resolves.toBeUndefined();

    const after = await ctx.prisma.incomingEmail.findUnique({
      where: { id: e.id },
      include: { targets: true, createdServiceRecord: { include: { targets: true } } },
    });
    // Heuristic result.
    expect(after?.kind).toBe('TICKET');
    expect(after?.vendorId).toBe(v.id);
    expect(after?.targets[0].itemId).toBe(item.id);
    // Heuristic auto-stub fired below, so this row graduates to LINKED too.
    expect(after?.state).toBe('LINKED');
    // No AI extraction on the fallback path.
    expect(after?.aiExtractedAt).toBeNull();
    expect(after?.aiExtractedSummary).toBeNull();
    // Heuristic TICKET + vendor + target → auto-stub.
    expect(after?.createdServiceRecord).not.toBeNull();
    expect(after?.createdServiceRecord?.targets[0].itemId).toBe(item.id);

    // An error AISuggestionLog row with errorReason set.
    const logs = await ctx.prisma.aISuggestionLog.findMany({
      where: { kind: 'incoming-email-classify' },
    });
    expect(logs).toHaveLength(1);
    expect(logs[0].errorReason).toBe('rate_limited');
    expect(logs[0].response).toBeNull();
    expect(sentryCaptured).toHaveLength(1);
  });

  it('a DB failure after a successful model call propagates; it is not an AI failure', async () => {
    // Fixture where the two paths disagree: the model says medium confidence
    // (no draft), while the heuristic would auto-stub (TICKET + the vendor's
    // own address + an item named in the body). Falling back here would file a
    // service record on weaker evidence than the answer we just paid for.
    const v = await ctx.prisma.vendor.create({
      data: { name: 'Acme HVAC', email: 'dispatch@acme.example' },
    });
    const item = await ctx.prisma.item.create({ data: { name: 'Heat Pump', categoryId } });
    mockResponse = {
      parsed_output: {
        ...(happyPath() as { parsed_output: Record<string, unknown> }).parsed_output,
        kind: 'TICKET',
        vendorId: v.id,
        targetItemId: item.id,
        confidence: 'medium',
      },
      usage: { input_tokens: 100, output_tokens: 50 },
    };
    const e = await makeEmail({
      messageId: '<db-blip@a>',
      fromAddress: 'dispatch@acme.example',
      subject: 'Service ticket — visit complete',
      bodyText: 'Performed maintenance on the Heat Pump today.',
    });

    // The first write after the model call is persistClassification's
    // transaction. Fail it the way a Postgres blip would.
    const { prisma } = await import('@/lib/db');
    const blip = new Error('Connection terminated unexpectedly');
    const spy = vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(blip);
    try {
      // A first attempt, with retries left: pg-boss will run it again.
      await expect(handle([{ data: { id: e.id }, retryCount: 0, retryLimit: 2 }])).rejects.toBe(
        blip,
      );
    } finally {
      spy.mockRestore();
    }

    expect(sentMessages).toHaveLength(1);
    // No heuristic fallback: nothing persisted, nothing drafted.
    const after = await ctx.prisma.incomingEmail.findUnique({ where: { id: e.id } });
    expect(after?.kind).toBe('UNKNOWN');
    expect(after?.createdServiceRecordId).toBeNull();
    expect(await ctx.prisma.serviceRecord.count()).toBe(0);
    // Only the successful call's log row, no second "AI failed" row.
    const logs = await ctx.prisma.aISuggestionLog.findMany({
      where: { kind: 'incoming-email-classify' },
    });
    expect(logs).toHaveLength(1);
    expect(logs[0].errorReason).toBeNull();
    // Not reported as an AI failure, and not yet at all: retries remain.
    expect(sentryCaptured).toHaveLength(0);
  });

  it('the LAST attempt failing is reported, since pg-boss reports nothing', async () => {
    const e = await makeEmail({ messageId: '<db-final@a>', subject: 'Invoice' });
    const { prisma } = await import('@/lib/db');
    const blip = new Error('Connection terminated unexpectedly');
    const spy = vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(blip);
    try {
      await expect(handle([{ data: { id: e.id }, retryCount: 2, retryLimit: 2 }])).rejects.toBe(
        blip,
      );
    } finally {
      spy.mockRestore();
    }
    expect(sentryCaptured).toEqual([blip]);
  });

  it('a model-reported cost the column cannot hold is dropped, not a poison job', async () => {
    // aiExtractedCost is Decimal(10,2); the schema's `cost` has no maximum
    // (it is also the model's grammar), and the sender can steer the number.
    mockResponse = {
      parsed_output: {
        ...(happyPath() as { parsed_output: Record<string, unknown> }).parsed_output,
        cost: 123_456_789,
        summary: 'Tune\u0000up',
        scope: 'Filter\u0000swap',
      },
      usage: { input_tokens: 100, output_tokens: 50 },
    };
    const e = await makeEmail({ messageId: '<huge-cost@a>', subject: 'Invoice' });

    await expect(
      handle([{ data: { id: e.id }, retryCount: 0, retryLimit: 2 }]),
    ).resolves.toBeUndefined();

    const after = await ctx.prisma.incomingEmail.findUnique({ where: { id: e.id } });
    expect(after?.aiExtractedCost).toBeNull();
    // Postgres text rejects NUL; the rest of the extraction is kept.
    expect(after?.aiExtractedSummary).toBe('Tuneup');
    expect(after?.aiExtractedScope).toBe('Filterswap');
    expect(after?.kind).toBe('INVOICE');
  });

  it('skips a missing row without throwing', async () => {
    await expect(handle([{ data: { id: 'does-not-exist' } }])).resolves.toBeUndefined();
    expect(sentMessages).toHaveLength(0);
  });

  it('preserves user-set LINKED state instead of downgrading on re-run', async () => {
    const v = await ctx.prisma.vendor.create({
      data: { name: 'Acme HVAC', email: 'billing@acme.example' },
    });
    const item = await ctx.prisma.item.create({ data: { name: 'Heat Pump', categoryId } });
    mockResponse = {
      parsed_output: {
        kind: 'TICKET',
        vendorId: v.id,
        targetItemId: item.id,
        targetSystemId: null,
        confidence: 'high',
        summary: 's',
        cost: null,
        performedOn: null,
        scope: 's',
        rationale: 'r',
      },
      usage: {},
    };
    const sr = await ctx.prisma.serviceRecord.create({
      data: { performedOn: todayCal(), summary: 'manual draft' },
    });
    const e = await ctx.prisma.incomingEmail.create({
      data: {
        messageId: '<linked@a>',
        fromAddress: 'billing@acme.example',
        subject: 'Service report — Heat Pump',
        receivedAt: new Date(),
        headersJson: {},
        state: 'LINKED',
        vendorId: v.id,
        createdServiceRecordId: sr.id,
        targets: { create: [{ itemId: item.id }] },
      },
    });

    await handle([{ data: { id: e.id } }]);

    const after = await ctx.prisma.incomingEmail.findUnique({
      where: { id: e.id },
      include: { targets: true },
    });
    expect(after?.state).toBe('LINKED');
    // Metadata still refreshes; only state + user-set targets preserved.
    expect(after?.kind).toBe('TICKET');
    expect(after?.targets).toHaveLength(1);
    expect(after?.targets[0].itemId).toBe(item.id);
    // Already linked → no second ServiceRecord.
    const srCount = await ctx.prisma.serviceRecord.count();
    expect(srCount).toBe(1);
  });
});

// PDF attachments are loaded by loadPdfAttachments() and forwarded to the
// (mocked) Anthropic call as `document` content blocks ahead of the user-text
// block. These cases (ported from the now-removed extract-job test) verify
// the size caps and mime gating that bound token usage.
describe('handleClassifyIncomingEmail — PDF attachments', () => {
  it('attaches PDF documents as content blocks when present', async () => {
    const e = await makeEmail({ messageId: '<pdf1@a>', subject: 'Invoice #4827' });
    const pdfDir = join(filesDir, 'pdfs', e.id);
    mkdirSync(pdfDir, { recursive: true });
    const pdfPath = join('pdfs', e.id, 'invoice.pdf');
    writeFileSync(join(filesDir, pdfPath), Buffer.from('%PDF-1.4 fake'));
    await ctx.prisma.attachment.create({
      data: {
        incomingEmailId: e.id,
        filename: 'invoice.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 13,
        storagePath: pdfPath,
        uploadedById: 'u1',
      },
    });

    await handle([{ data: { id: e.id } }]);

    expect(sentMessages).toHaveLength(1);
    const sent = sentMessages[0] as { messages: Array<{ content: unknown }> };
    const content = sent.messages[0].content as Array<{
      type: string;
      source?: { media_type: string };
    }>;
    // Documents come first (Anthropic recommends docs before instruction text),
    // then the user-text block.
    expect(content[0].type).toBe('document');
    expect(content[0].source?.media_type).toBe('application/pdf');
    expect(content.at(-1)?.type).toBe('text');
  });

  it('skips non-PDF attachments (images etc.)', async () => {
    const e = await makeEmail({ messageId: '<img@a>', subject: 'Invoice #4827' });
    const dir = join(filesDir, 'imgs', e.id);
    mkdirSync(dir, { recursive: true });
    const path = join('imgs', e.id, 'photo.jpg');
    writeFileSync(join(filesDir, path), Buffer.from([0xff, 0xd8, 0xff]));
    await ctx.prisma.attachment.create({
      data: {
        incomingEmailId: e.id,
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 3,
        storagePath: path,
        uploadedById: 'u1',
      },
    });

    await handle([{ data: { id: e.id } }]);

    const sent = sentMessages[0] as { messages: Array<{ content: unknown }> };
    const content = sent.messages[0].content as Array<{ type: string }>;
    expect(content.filter((c) => c.type === 'document')).toHaveLength(0);
    expect(content.some((c) => c.type === 'text')).toBe(true);
  });

  it('skips PDFs over the 10MB per-file cap', async () => {
    const e = await makeEmail({ messageId: '<huge@a>', subject: 'Invoice #4827' });
    const dir = join(filesDir, 'pdfs', e.id);
    mkdirSync(dir, { recursive: true });
    const path = join('pdfs', e.id, 'huge.pdf');
    writeFileSync(join(filesDir, path), Buffer.from('%PDF-1.4'));
    await ctx.prisma.attachment.create({
      data: {
        incomingEmailId: e.id,
        filename: 'huge.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 11 * 1024 * 1024, // > MAX_PDF_BYTES; sizeBytes drives the gate
        storagePath: path,
        uploadedById: 'u1',
      },
    });

    await handle([{ data: { id: e.id } }]);

    const sent = sentMessages[0] as { messages: Array<{ content: unknown }> };
    const content = sent.messages[0].content as Array<{ type: string }>;
    expect(content.filter((c) => c.type === 'document')).toHaveLength(0);
  });
});

// S-H2: a stranger's email must not write a service record with no human in
// the loop. Every other auto-stub input is steerable by the email body.
describe('handleClassifyIncomingEmail — DMARC gate on auto-stub', () => {
  async function arrangeHighConfidenceInvoice(
    messageId: string,
    authResults: Prisma.InputJsonValue | null,
    fromAddress?: string,
  ) {
    const v = await ctx.prisma.vendor.create({
      data: { name: 'Acme HVAC', email: 'billing@acme.example' },
    });
    const item = await ctx.prisma.item.create({ data: { name: 'Heat Pump', categoryId } });
    mockResponse = {
      parsed_output: {
        kind: 'INVOICE',
        vendorId: v.id,
        targetItemId: item.id,
        targetSystemId: null,
        confidence: 'high',
        summary: 'Heat pump spring tune-up',
        cost: 185.0,
        performedOn: '2026-04-15',
        scope: 'Replaced air filter; cleaned coils.',
        rationale: 'Clear invoice from known vendor.',
      },
      usage: {},
    };
    const e = await makeEmail({
      messageId,
      fromAddress,
      subject: 'Invoice #5512 for Heat Pump service',
      bodyText: 'Amount due $185.',
      authResults,
    });
    return { e, v, item };
  }

  async function expectClassifiedButNotStubbed(emailId: string, vendorId: string, itemId: string) {
    const after = await ctx.prisma.incomingEmail.findUnique({
      where: { id: emailId },
      include: { targets: true },
    });
    // Classification still lands, so the user sees the suggestion in triage...
    expect(after?.kind).toBe('INVOICE');
    expect(after?.vendorId).toBe(vendorId);
    expect(after?.targets[0].itemId).toBe(itemId);
    expect(after?.state).toBe('AUTO_LINKED');
    // ...but nothing was written on the sender's say-so.
    expect(after?.createdServiceRecordId).toBeNull();
    expect(await ctx.prisma.serviceRecord.count()).toBe(0);
  }

  it('DMARC pass -> auto-stubs (control)', async () => {
    const { e } = await arrangeHighConfidenceInvoice('<dmarc-pass@a>', DMARC_PASS);
    await handle([{ data: { id: e.id } }]);
    const after = await ctx.prisma.incomingEmail.findUnique({ where: { id: e.id } });
    expect(after?.createdServiceRecordId).not.toBeNull();
    expect(after?.state).toBe('LINKED');
  });

  it('DMARC fail -> classifies but does NOT auto-stub', async () => {
    const { e, v, item } = await arrangeHighConfidenceInvoice('<dmarc-fail@a>', DMARC_FAIL);
    await handle([{ data: { id: e.id } }]);
    await expectClassifiedButNotStubbed(e.id, v.id, item.id);
  });

  it('no stored auth results -> does NOT auto-stub (fail-closed)', async () => {
    const { e, v, item } = await arrangeHighConfidenceInvoice('<dmarc-missing@a>', null);
    await handle([{ data: { id: e.id } }]);
    await expectClassifiedButNotStubbed(e.id, v.id, item.id);
  });

  it('the old fixture shape { result: "pass" } -> does NOT auto-stub (fail-closed)', async () => {
    const { e, v, item } = await arrangeHighConfidenceInvoice('<dmarc-legacy@a>', {
      dkim: null,
      spf: null,
      dmarc: { result: 'pass' },
    });
    await handle([{ data: { id: e.id } }]);
    await expectClassifiedButNotStubbed(e.id, v.id, item.id);
  });

  // DMARC proves the From DOMAIN. Whoever owns any domain passes DMARC for it,
  // and the vendor on the AI path is a model output the body can steer.
  it("DMARC pass from a domain that is not the vendor's -> does NOT auto-stub", async () => {
    const { e, v, item } = await arrangeHighConfidenceInvoice(
      '<dmarc-pass-unbound@a>',
      DMARC_PASS,
      'billing@acme-hvac-invoices.example',
    );
    await handle([{ data: { id: e.id } }]);
    await expectClassifiedButNotStubbed(e.id, v.id, item.id);
  });

  it("DMARC pass from another address on the vendor's own domain -> auto-stubs", async () => {
    const { e } = await arrangeHighConfidenceInvoice(
      '<dmarc-pass-same-domain@a>',
      DMARC_PASS,
      'accounts@acme.example',
    );
    await handle([{ data: { id: e.id } }]);
    const after = await ctx.prisma.incomingEmail.findUnique({ where: { id: e.id } });
    expect(after?.createdServiceRecordId).not.toBeNull();
  });

  it('the heuristic fallback does not auto-stub on a name-only vendor match', async () => {
    const v = await ctx.prisma.vendor.create({
      data: { name: 'Acme HVAC', email: 'dispatch@acme.example' },
    });
    const item = await ctx.prisma.item.create({ data: { name: 'Heat Pump', categoryId } });
    mockResponse = () => {
      throw Object.assign(new Error('rate limited'), { status: 429 });
    };
    const e = await makeEmail({
      messageId: '<dmarc-pass-name-only@a>',
      fromAddress: 'noreply@elsewhere.example', // passes DMARC for its OWN domain
      fromName: 'Acme HVAC',
      subject: 'Service ticket — visit complete',
      bodyText: 'Performed maintenance on the Heat Pump today.',
      authResults: DMARC_PASS,
    });

    await handle([{ data: { id: e.id } }]);

    const after = await ctx.prisma.incomingEmail.findUnique({ where: { id: e.id } });
    // Still a useful triage suggestion...
    expect(after?.vendorId).toBe(v.id);
    expect(after?.state).toBe('AUTO_LINKED');
    // ...but no record written on a display name.
    expect(after?.createdServiceRecordId).toBeNull();
    expect(await ctx.prisma.serviceRecord.count()).toBe(0);
    expect(item.id).toBeTruthy();
  });

  it('the heuristic fallback honours the gate too', async () => {
    const v = await ctx.prisma.vendor.create({
      data: { name: 'Acme HVAC', email: 'dispatch@acme.example' },
    });
    const item = await ctx.prisma.item.create({ data: { name: 'Heat Pump', categoryId } });
    // Force the fallback, which an attacker can also do (e.g. a PDF that
    // blows the token ceiling).
    mockResponse = () => {
      throw Object.assign(new Error('rate limited'), { status: 429 });
    };
    const e = await makeEmail({
      messageId: '<dmarc-fail-heuristic@a>',
      fromAddress: 'dispatch@acme.example', // exact Vendor.email match: what spoofing buys
      subject: 'Service ticket — visit complete',
      bodyText: 'Performed maintenance on the Heat Pump today.',
      authResults: DMARC_FAIL,
    });

    await handle([{ data: { id: e.id } }]);

    const after = await ctx.prisma.incomingEmail.findUnique({
      where: { id: e.id },
      include: { targets: true },
    });
    expect(after?.kind).toBe('TICKET');
    expect(after?.vendorId).toBe(v.id);
    expect(after?.targets[0].itemId).toBe(item.id);
    expect(after?.state).toBe('AUTO_LINKED');
    expect(after?.createdServiceRecordId).toBeNull();
    expect(await ctx.prisma.serviceRecord.count()).toBe(0);
  });
});

// The classifier reads the row, then waits on the model. Whatever a member does
// with the email in that window is the newer decision, and auto-stub must not
// override it: no draft from an archived or triaged email, and never a second
// draft over the member's own.
describe('handleClassifyIncomingEmail — member triage wins over auto-stub', () => {
  async function arrange(messageId: string) {
    const v = await ctx.prisma.vendor.create({
      data: { name: 'Acme HVAC', email: 'billing@acme.example' },
    });
    const item = await ctx.prisma.item.create({ data: { name: 'Heat Pump', categoryId } });
    mockResponse = {
      parsed_output: {
        kind: 'INVOICE',
        vendorId: v.id,
        targetItemId: item.id,
        targetSystemId: null,
        confidence: 'high',
        summary: 'Heat pump spring tune-up',
        cost: 185.0,
        performedOn: '2026-04-15',
        scope: 'Replaced air filter; cleaned coils.',
        rationale: 'Clear invoice from known vendor.',
      },
      usage: {},
    };
    const e = await makeEmail({
      messageId,
      subject: 'Invoice #5512 for Heat Pump service',
      bodyText: 'Amount due $185.',
    });
    return { e, v, item };
  }

  const archive = (id: string) =>
    ctx.prisma.incomingEmail.update({
      where: { id },
      data: { state: 'ARCHIVED', archivedAt: new Date() },
    });

  it('an email archived before the job runs is not drafted', async () => {
    const { e } = await arrange('<archived-before@a>');
    await archive(e.id);

    await handle([{ data: { id: e.id } }]);

    const after = await ctx.prisma.incomingEmail.findUnique({
      where: { id: e.id },
      include: { targets: true },
    });
    expect(after?.state).toBe('ARCHIVED');
    expect(after?.kind).toBe('INVOICE'); // metadata still refreshes
    expect(after?.targets).toHaveLength(0);
    expect(after?.createdServiceRecordId).toBeNull();
    expect(await ctx.prisma.serviceRecord.count()).toBe(0);
  });

  it('an email archived while the model call is in flight is not drafted', async () => {
    const { e } = await arrange('<archived-during@a>');
    duringModelCall = async () => {
      await archive(e.id);
    };

    await handle([{ data: { id: e.id } }]);

    const after = await ctx.prisma.incomingEmail.findUnique({
      where: { id: e.id },
      include: { targets: true },
    });
    expect(after?.state).toBe('ARCHIVED');
    expect(after?.archivedAt).not.toBeNull();
    expect(after?.targets).toHaveLength(0);
    expect(after?.createdServiceRecordId).toBeNull();
    expect(await ctx.prisma.serviceRecord.count()).toBe(0);
  });

  it("a member's link made during the model call keeps its state and targets", async () => {
    const { e } = await arrange('<linked-during@a>');
    const other = await ctx.prisma.item.create({ data: { name: 'Water Heater', categoryId } });
    duringModelCall = async () => {
      await ctx.prisma.incomingEmail.update({
        where: { id: e.id },
        data: { state: 'LINKED', targets: { create: [{ itemId: other.id }] } },
      });
    };

    await handle([{ data: { id: e.id } }]);

    const after = await ctx.prisma.incomingEmail.findUnique({
      where: { id: e.id },
      include: { targets: true },
    });
    expect(after?.state).toBe('LINKED');
    expect(after?.targets.map((t) => t.itemId)).toEqual([other.id]);
    expect(after?.createdServiceRecordId).toBeNull();
    expect(await ctx.prisma.serviceRecord.count()).toBe(0);
  });

  it("a member's vendor link made during the model call is kept", async () => {
    const { e } = await arrange('<vendor-during@a>');
    const memberVendor = await ctx.prisma.vendor.create({ data: { name: 'Other Plumbing' } });
    duringModelCall = async () => {
      await ctx.prisma.incomingEmail.update({
        where: { id: e.id },
        data: { state: 'LINKED', vendorId: memberVendor.id },
      });
    };

    await handle([{ data: { id: e.id } }]);

    const after = await ctx.prisma.incomingEmail.findUnique({ where: { id: e.id } });
    expect(after?.state).toBe('LINKED');
    // The model chose the Acme vendor; the member's choice stands.
    expect(after?.vendorId).toBe(memberVendor.id);
    expect(after?.kind).toBe('INVOICE');
    expect(await ctx.prisma.serviceRecord.count()).toBe(0);
  });

  it("a member's draft made during the model call is not overwritten", async () => {
    const { e, v } = await arrange('<drafted-during@a>');
    const { createServiceRecordForEmail } = await import(
      '@/lib/incoming-email/create-service-record'
    );
    let memberDraftId = '';
    duringModelCall = async () => {
      const created = await ctx.prisma.$transaction((tx) =>
        createServiceRecordForEmail(tx, {
          incomingEmailId: e.id,
          vendorId: v.id,
          performedOn: todayCal(),
          summary: 'member draft',
          notes: '',
          targets: [],
        }),
      );
      memberDraftId = created.serviceRecordId;
    };

    await handle([{ data: { id: e.id } }]);

    const after = await ctx.prisma.incomingEmail.findUnique({ where: { id: e.id } });
    expect(after?.createdServiceRecordId).toBe(memberDraftId);
    const records = await ctx.prisma.serviceRecord.findMany({ select: { id: true } });
    expect(records.map((r) => r.id)).toEqual([memberDraftId]);
  });
});

describe('createServiceRecordForEmail — the draft claim', () => {
  it('a second draft for the same email throws and rolls its record back', async () => {
    const { createServiceRecordForEmail, DraftAlreadyClaimedError } = await import(
      '@/lib/incoming-email/create-service-record'
    );
    const e = await makeEmail({ messageId: '<double-draft@a>', subject: 'Invoice' });
    const draft = (summary: string) =>
      ctx.prisma.$transaction((tx) =>
        createServiceRecordForEmail(tx, {
          incomingEmailId: e.id,
          vendorId: null,
          performedOn: todayCal(),
          summary,
          notes: '',
          targets: [],
        }),
      );

    const first = await draft('first');
    await expect(draft('second')).rejects.toBeInstanceOf(DraftAlreadyClaimedError);

    const after = await ctx.prisma.incomingEmail.findUnique({ where: { id: e.id } });
    expect(after?.createdServiceRecordId).toBe(first.serviceRecordId);
    expect(await ctx.prisma.serviceRecord.count()).toBe(1);
  });

  it('onlyIfStateIn refuses an archived email', async () => {
    const { createServiceRecordForEmail, DraftAlreadyClaimedError } = await import(
      '@/lib/incoming-email/create-service-record'
    );
    const e = await makeEmail({ messageId: '<archived-claim@a>', subject: 'Invoice' });
    await ctx.prisma.incomingEmail.update({
      where: { id: e.id },
      data: { state: 'ARCHIVED', archivedAt: new Date() },
    });

    await expect(
      ctx.prisma.$transaction((tx) =>
        createServiceRecordForEmail(tx, {
          incomingEmailId: e.id,
          vendorId: null,
          performedOn: todayCal(),
          summary: 'auto',
          notes: '',
          targets: [],
          onlyIfStateIn: ['UNTRIAGED', 'AUTO_LINKED'],
        }),
      ),
    ).rejects.toBeInstanceOf(DraftAlreadyClaimedError);
    expect(await ctx.prisma.serviceRecord.count()).toBe(0);
  });
});
