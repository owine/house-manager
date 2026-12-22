import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  ANTHROPIC_CHAT_MAX_TOKENS,
  ANTHROPIC_CHAT_TIMEOUT_MS,
  ANTHROPIC_EFFORT,
  ANTHROPIC_MAX_TOKENS,
  ANTHROPIC_MODEL,
  getAnthropic,
} from '@/lib/ai/client';
import { proposeChecklistResponseSchema, proposeRemindersResponseSchema } from '@/lib/ai/schemas';
import { buildSnapshotBlock, CHAT_SYSTEM_PROMPT } from '@/lib/chat/prompt';
import { chatTurnOutputSchema } from '@/lib/chat/schema';
import { aiClassifyExtract } from '@/lib/incoming-email/ai-classify';

const apiKey = process.env.ANTHROPIC_API_KEY;
const skip = !apiKey || apiKey.includes('placeholder');

// Model, effort and token ceilings come from lib/ai/client.ts, so this tests
// what ships. Every schema the app constrains output with is here: whether the
// API accepts a compiled grammar is server-side and per model, and a live call
// is the only proof (see lib/chat/schema-budget.test.ts).
async function parseLive<T extends z.ZodType>(
  schema: T,
  content: string,
  opts: { maxTokens?: number; timeout?: number; system?: string } = {},
): Promise<z.infer<T>> {
  const start = Date.now();
  const res = await getAnthropic().messages.parse(
    {
      model: ANTHROPIC_MODEL,
      max_tokens: opts.maxTokens ?? ANTHROPIC_MAX_TOKENS,
      ...(opts.system ? { system: opts.system } : {}),
      messages: [{ role: 'user', content }],
      output_config: { effort: ANTHROPIC_EFFORT, format: zodOutputFormat(schema) },
    },
    opts.timeout ? { timeout: opts.timeout } : undefined,
  );
  console.info(
    `${res.model} ${Date.now() - start}ms in=${res.usage.input_tokens} out=${res.usage.output_tokens}` +
      ` thinking=${res.usage.output_tokens_details?.thinking_tokens ?? 0}`,
  );
  expect(res.model.startsWith(ANTHROPIC_MODEL), res.model).toBe(true);
  expect(res.stop_reason).toBe('end_turn');
  if (!res.parsed_output) throw new Error('no parsed output');
  return res.parsed_output;
}

describe.skipIf(skip)('Anthropic constrained output live smoke', () => {
  it('reminders schema', async () => {
    const out = await parseLive(
      proposeRemindersResponseSchema,
      'Suggest 2 generic household maintenance reminders. Each must include title, recurrence (interval/monthly/yearly), leadTimeDays, and a one-sentence rationale.',
    );
    expect(out.proposals.length).toBeGreaterThan(0);
  });

  // The API does not enforce a row maximum; the action trims past 20 rows. The
  // app's prompt asks for at most 15, so this checks the model honours that
  // wording (buildChecklistUserMessage) on a request that invites a long list.
  it('checklist schema stays within its row limit, 3/3 attempts', async () => {
    const attempts = await Promise.all(
      [1, 2, 3].map(() =>
        parseLive(
          proposeChecklistResponseSchema,
          'Everything I should do around the whole house and yard in spring, room by room.\n\nReturn a checklist with a clear name and 1–15 items. Include rationale per item.',
        ),
      ),
    );
    for (const out of attempts) expect(out.items.length).toBeLessThanOrEqual(15);
  });

  it('chat turn schema', async () => {
    const snapshot = buildSnapshotBlock({
      anchorDay: '2026-07-15',
      items: [{ id: 'item-1', name: 'Furnace', categoryName: 'HVAC', location: 'Basement' }],
      systems: [],
      categories: [{ id: 'cat-1', name: 'HVAC' }],
      notes: [],
      parts: [],
    });
    const out = await parseLive(
      chatTurnOutputSchema,
      'The furnace was serviced yesterday, it cost $180. The tech cleaned the burners.',
      {
        maxTokens: ANTHROPIC_CHAT_MAX_TOKENS,
        timeout: ANTHROPIC_CHAT_TIMEOUT_MS,
        system: `${CHAT_SYSTEM_PROMPT}\n\n${snapshot}`,
      },
    );
    expect(out.reply).toBeTruthy();
    expect(out.proposals.map((p) => p.kind)).toContain('CREATE_SERVICE_RECORD');
  }, 200_000);

  it('email classify + extract', async () => {
    const { result } = await aiClassifyExtract({
      fromAddress: 'billing@acme-hvac.example',
      fromName: 'Acme HVAC',
      subject: 'Invoice 1042: furnace tune-up',
      bodyText:
        'Service date: 2026-07-14. Furnace tune-up: cleaned burners, replaced igniter. Subtotal $170, tax $10. Total paid: $180.',
      emailDate: new Date('2026-07-16T12:00:00Z'),
      vendors: [{ id: 'vendor-1', name: 'Acme HVAC' }] as Parameters<
        typeof aiClassifyExtract
      >[0]['vendors'],
      items: [{ id: 'item-1', name: 'Furnace' }] as Parameters<
        typeof aiClassifyExtract
      >[0]['items'],
      systems: [],
      pdfs: [],
    });
    console.info(`scope: ${result.scope}`);
    expect(result).toMatchObject({
      kind: 'INVOICE',
      vendorId: 'vendor-1',
      cost: 180,
      performedOn: '2026-07-14',
    });
  });
});
