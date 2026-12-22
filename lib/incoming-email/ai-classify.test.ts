import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import * as aiClient from '@/lib/ai/client';
import { MAX_SCOPE_CHARS, MAX_SUMMARY_CHARS } from '@/lib/ai/schemas';
import { createServiceRecordSchema } from '@/lib/service-records/schema';
import { aiClassifyExtract, shouldAutoStub, validateCandidateIds } from './ai-classify';

describe('validateCandidateIds', () => {
  const vendors = [{ id: 'v1', name: 'Acme' }];
  const items = [{ id: 'i1', name: 'Furnace' }];
  const systems = [{ id: 's1', name: 'HVAC' }];
  it('keeps ids that exist in the candidate lists', () => {
    expect(
      validateCandidateIds(
        { vendorId: 'v1', targetItemId: 'i1', targetSystemId: null },
        { vendors, items, systems },
      ),
    ).toEqual({ vendorId: 'v1', targetItemId: 'i1', targetSystemId: null });
  });
  it('drops hallucinated ids to null', () => {
    expect(
      validateCandidateIds(
        { vendorId: 'v-nope', targetItemId: 'i-nope', targetSystemId: 's-nope' },
        { vendors, items, systems },
      ),
    ).toEqual({ vendorId: null, targetItemId: null, targetSystemId: null });
  });
  it('keeps item over system when both returned', () => {
    expect(
      validateCandidateIds(
        { vendorId: null, targetItemId: 'i1', targetSystemId: 's1' },
        { vendors, items, systems },
      ),
    ).toEqual({ vendorId: null, targetItemId: 'i1', targetSystemId: null });
  });
});

describe('shouldAutoStub', () => {
  const base = {
    vendorId: 'v1',
    targetItemId: 'i1',
    targetSystemId: null,
    confidence: 'high' as const,
    dmarcPassed: true,
    senderBound: true,
  };
  it('stubs for TICKET and INVOICE at high confidence with vendor+target', () => {
    expect(shouldAutoStub({ ...base, kind: 'TICKET' })).toBe(true);
    expect(shouldAutoStub({ ...base, kind: 'INVOICE' })).toBe(true);
  });
  it('does not stub for ESTIMATE or UNKNOWN', () => {
    expect(shouldAutoStub({ ...base, kind: 'ESTIMATE' })).toBe(false);
    expect(shouldAutoStub({ ...base, kind: 'UNKNOWN' })).toBe(false);
  });
  it('does not stub below high confidence', () => {
    expect(shouldAutoStub({ ...base, kind: 'TICKET', confidence: 'medium' })).toBe(false);
  });
  it('does not stub without vendor or without a target', () => {
    expect(shouldAutoStub({ ...base, kind: 'TICKET', vendorId: null })).toBe(false);
    expect(
      shouldAutoStub({ ...base, kind: 'TICKET', targetItemId: null, targetSystemId: null }),
    ).toBe(false);
  });
  // Every other input is a model output that the email body can steer; this
  // is the one a sender can't forge.
  it('does not stub when the sender did not pass DMARC, however sure the model is', () => {
    expect(shouldAutoStub({ ...base, kind: 'TICKET', dmarcPassed: false })).toBe(false);
    expect(shouldAutoStub({ ...base, kind: 'INVOICE', dmarcPassed: false })).toBe(false);
  });
  // DMARC proves the From domain, not that it is the vendor's; vendorId is a
  // model output.
  it('does not stub when the sender is not bound to the vendor, even with DMARC', () => {
    expect(shouldAutoStub({ ...base, kind: 'TICKET', senderBound: false })).toBe(false);
    expect(shouldAutoStub({ ...base, kind: 'INVOICE', senderBound: false })).toBe(false);
  });
});

describe('aiClassifyExtract — over-long fields', () => {
  // Real SDK over a fake transport: the failure this guards against is the
  // SDK's own schema check throwing inside `messages.parse`.
  async function classifyWith(overrides: {
    summary?: string | null;
    scope?: string | null;
    rationale?: string;
  }) {
    const output = {
      kind: 'INVOICE',
      vendorId: 'v1',
      targetItemId: null,
      targetSystemId: null,
      confidence: 'high',
      summary: 'Furnace tune-up',
      cost: 180,
      performedOn: '2026-07-14',
      scope: 'Cleaned burners.',
      rationale: 'Clear invoice.',
      ...overrides,
    };
    const client = new Anthropic({
      apiKey: 'test',
      maxRetries: 0,
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-haiku-5-5',
            content: [{ type: 'text', text: JSON.stringify(output) }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    const spy = vi.spyOn(aiClient, 'getAnthropic').mockReturnValue(client);
    try {
      const { result } = await aiClassifyExtract({
        fromAddress: 'a@b.example',
        fromName: null,
        subject: 's',
        bodyText: 'b',
        emailDate: new Date('2026-07-16T12:00:00Z'),
        vendors: [],
        items: [],
        systems: [],
        pdfs: [],
      });
      return result;
    } finally {
      spy.mockRestore();
    }
  }

  it('keeps a scope past the 2000 characters the model is asked for', async () => {
    const scope = 'x'.repeat(5000);
    expect(await classifyWith({ scope })).toMatchObject({ kind: 'INVOICE', cost: 180, scope });
  });

  it('clips at the service-record notes limit', async () => {
    const { scope } = await classifyWith({ scope: 'x'.repeat(25_000) });
    expect(scope).toHaveLength(MAX_SCOPE_CHARS);
    // The promoted record has to stay saveable in the edit form.
    const record = {
      targets: [],
      selfPerformed: true,
      performedOn: '2026-07-14',
      summary: 's',
      notes: scope,
    };
    expect(createServiceRecordSchema.safeParse(record).success).toBe(true);
  });

  it('clips a long summary at the service-record summary limit', async () => {
    const { summary } = await classifyWith({ summary: 'x'.repeat(300) });
    expect(summary).toHaveLength(MAX_SUMMARY_CHARS);
    const record = { targets: [], selfPerformed: true, performedOn: '2026-07-14', summary };
    expect(createServiceRecordSchema.safeParse(record).success).toBe(true);
  });

  it('accepts a long rationale', async () => {
    const rationale = 'x'.repeat(1500);
    expect(await classifyWith({ rationale })).toMatchObject({ kind: 'INVOICE', rationale });
  });

  it('leaves null fields null', async () => {
    expect(await classifyWith({ summary: null, scope: null })).toMatchObject({
      summary: null,
      scope: null,
    });
  });
});
