'use server';
import type { ParsedMessage } from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { auth } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { enqueueEmbed } from '@/lib/embedding/enqueue';
import { getHouseTimezone } from '@/lib/house-profile/queries';
import { getLogger } from '@/lib/logger';
import type { ActionResult } from '@/lib/result';
import { enqueueSearchIndex } from '@/lib/search/client';
import { type CalendarDate, startOfDayUtc } from '@/lib/time/tz';
import { ANTHROPIC_EFFORT, ANTHROPIC_MAX_TOKENS, ANTHROPIC_MODEL, getAnthropic } from '../client';
import { buildSuggestContext } from '../context-builder';
import { createSuggestionLog, markAccepted, usageLogFields } from '../log';
import { buildSystemBlocks, seasonForDate } from '../prompts';
import { reserveRateLimit } from '../rate-limit';
import {
  MAX_CHECKLIST_ITEMS,
  type ProposedChecklistItem,
  proposeChecklistResponseSchema,
} from '../schemas';
import {
  ChecklistNotFoundError,
  classifyAnthropicError,
  classifyStopReason,
  userFacingMessage,
} from './_shared';

const logger = getLogger('ai.suggest.checklist');

const proposeChecklistInputSchema = z.discriminatedUnion('mode', [
  // No season from the client: it came from the browser's clock read in UTC,
  // which said winter on the evening of Nov 30 in Chicago. The server reads it
  // off the house day. (z.object strips a `season` an old bundle still sends.)
  z.object({ mode: z.literal('seasonal') }),
  z.object({ mode: z.literal('freeform'), freeFormPrompt: z.string().min(3).max(2000) }),
  z.object({ mode: z.literal('append'), forChecklistId: z.string().min(1) }),
]);
export type ProposeChecklistInput = z.infer<typeof proposeChecklistInputSchema>;

export type ProposeChecklistData = {
  logId: string;
  name: string;
  description?: string;
  items: ProposedChecklistItem[];
};

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function buildChecklistUserMessage(
  input: ProposeChecklistInput,
  houseToday: CalendarDate,
  appendingTo?: string,
): string {
  if (input.mode === 'seasonal') {
    // Both read off the house day, a CalendarDate, so UTC getters are right.
    const season = seasonForDate(houseToday);
    const year = houseToday.getUTCFullYear();
    return `Generate a ${season} maintenance checklist (5–15 items) tailored to the inventory and house profile. Pick a name like "${capitalize(season)} ${year} Maintenance".`;
  }
  if (input.mode === 'freeform') {
    return `${input.freeFormPrompt}\n\nReturn a checklist with a clear name and 1–15 items. Include rationale per item.`;
  }
  return `Suggest 3–10 additional items for the existing checklist "${appendingTo ?? input.forChecklistId}". Keep the existing name in your response — only suggest new items.`;
}

export async function proposeChecklist(
  rawInput: unknown,
): Promise<ActionResult<ProposeChecklistData>> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, formError: 'Unauthorized' };
  const userId = session.user.id;

  const parsed = proposeChecklistInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      fieldErrors: parsed.error.flatten().fieldErrors as Record<string, string[]>,
    };
  }
  const input = parsed.data;

  let appendingTo: { id: string; name: string } | null = null;
  if (input.mode === 'append') {
    const found = await prisma.checklist.findUnique({
      where: { id: input.forChecklistId },
      select: { id: true, name: true },
    });
    if (!found) return { ok: false, formError: 'Checklist not found.' };
    appendingTo = found;
  }

  const rl = await reserveRateLimit(userId, 'checklist', ANTHROPIC_MODEL);
  if (!rl.allowed) {
    await createSuggestionLog({
      userId,
      kind: 'checklist',
      userPrompt: input.mode === 'freeform' ? input.freeFormPrompt : null,
      inventorySnapshotIds: [],
      response: null,
      errorReason: 'user_rate_limit',
      model: ANTHROPIC_MODEL,
    });
    logger.info(
      { event: 'ai.suggest', kind: 'checklist', userId, ok: false, errorReason: 'user_rate_limit' },
      'rate-limited',
    );
    return { ok: false, formError: `Hourly limit reached (${rl.used}/${rl.limit}).` };
  }

  // `today` is rendered into the prompt as a UTC day (`toISOString().slice(0,10)`)
  // and drives seasonForDate, here and in the seasonal user message. Passing a raw instant told the model TOMORROW's
  // date every evening after 7pm Chicago. Reduce it to the house day first.
  const houseToday = startOfDayUtc(new Date(), await getHouseTimezone());

  const ctx = await buildSuggestContext({ today: houseToday });

  const start = Date.now();
  let result: ParsedMessage<z.infer<typeof proposeChecklistResponseSchema>>;
  try {
    result = await getAnthropic().messages.parse({
      model: ANTHROPIC_MODEL,
      max_tokens: ANTHROPIC_MAX_TOKENS,
      system: buildSystemBlocks({
        profile: ctx.profile,
        today: houseToday,
        inventory: ctx.inventory,
      }),
      messages: [
        { role: 'user', content: buildChecklistUserMessage(input, houseToday, appendingTo?.name) },
      ],
      output_config: {
        effort: ANTHROPIC_EFFORT,
        format: zodOutputFormat(proposeChecklistResponseSchema),
      },
    });
  } catch (e) {
    const errorReason = classifyAnthropicError(e);
    await createSuggestionLog({
      reservationId: rl.reservationId,
      userId,
      kind: 'checklist',
      userPrompt: input.mode === 'freeform' ? input.freeFormPrompt : null,
      inventorySnapshotIds: ctx.inventorySnapshotIds,
      response: null,
      errorReason,
      model: ANTHROPIC_MODEL,
      latencyMs: Date.now() - start,
    });
    logger.info(
      { event: 'ai.suggest', kind: 'checklist', userId, ok: false, errorReason },
      'anthropic call failed',
    );
    return { ok: false, formError: userFacingMessage(errorReason) };
  }

  // `parsed_output` is `T | null` on the SDK type — see the same guard in
  // ./reminders.ts. The old cast asserted non-null and the next read threw a
  // raw TypeError outside the try, past every error path below.
  const parsedResp = result.parsed_output;
  if (!parsedResp) {
    // A truncated or refused response is a distinct diagnosis from "the
    // model returned a shape we could not parse" — record which it was.
    const errorReason = classifyStopReason(result.stop_reason) ?? 'schema_violation';
    await createSuggestionLog({
      reservationId: rl.reservationId,
      userId,
      kind: 'checklist',
      userPrompt: input.mode === 'freeform' ? input.freeFormPrompt : null,
      inventorySnapshotIds: ctx.inventorySnapshotIds,
      response: null,
      errorReason,
      model: ANTHROPIC_MODEL,
      latencyMs: Date.now() - start,
    });
    logger.info(
      {
        event: 'ai.suggest',
        kind: 'checklist',
        userId,
        ok: false,
        errorReason,
      },
      'no parsed output',
    );
    return { ok: false, formError: userFacingMessage(errorReason) };
  }
  const usage = result.usage;
  // The log row below keeps the full response; only what the user sees is cut.
  const items = parsedResp.items.slice(0, MAX_CHECKLIST_ITEMS);

  const log = await createSuggestionLog({
    reservationId: rl.reservationId,
    userId,
    kind: 'checklist',
    userPrompt: input.mode === 'freeform' ? input.freeFormPrompt : null,
    inventorySnapshotIds: ctx.inventorySnapshotIds,
    response: parsedResp,
    model: ANTHROPIC_MODEL,
    ...usageLogFields(usage),
    latencyMs: Date.now() - start,
  });

  logger.info(
    {
      event: 'ai.suggest',
      kind: 'checklist',
      userId,
      latencyMs: Date.now() - start,
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      cacheReadTokens: usage.cache_read_input_tokens,
      trimmedItems: parsedResp.items.length - items.length,
      ok: true,
    },
    'success',
  );

  return {
    ok: true,
    data: {
      logId: log.id,
      name: parsedResp.name,
      description: parsedResp.description,
      items,
    },
  };
}

// ─── saveAcceptedChecklist ───────────────────────────────────────────────────

export async function saveAcceptedChecklist(input: {
  logId: string;
  name: string;
  description?: string;
  items: ProposedChecklistItem[];
  appendToChecklistId?: string;
}): Promise<ActionResult<{ checklistId: string }>> {
  const session = await auth();
  if (!session?.user) return { ok: false, formError: 'Unauthorized' };

  if (!input.items || input.items.length === 0) {
    return { ok: false, formError: 'No items selected.' };
  }
  // `name` required for the create path; ignored for the append path.
  if (!input.appendToChecklistId && (!input.name || input.name.trim().length === 0)) {
    return { ok: false, formError: 'Checklist name is required.' };
  }

  const createdItemIds: string[] = [];
  let checklistId: string;
  try {
    checklistId = await prisma.$transaction(async (tx) => {
      let target: { id: string; nextPosition: number };

      if (input.appendToChecklistId) {
        const existing = await tx.checklist.findUnique({
          where: { id: input.appendToChecklistId },
          include: { items: { orderBy: { position: 'desc' }, take: 1 } },
        });
        if (!existing) throw new ChecklistNotFoundError();
        target = {
          id: existing.id,
          nextPosition: (existing.items[0]?.position ?? -1) + 1,
        };
      } else {
        const created = await tx.checklist.create({
          data: { name: input.name, description: input.description },
        });
        target = { id: created.id, nextPosition: 0 };
      }

      for (let i = 0; i < input.items.length; i++) {
        const row = input.items[i];
        const ci = await tx.checklistItem.create({
          data: {
            checklistId: target.id,
            position: target.nextPosition + i,
            title: row.title,
            itemId: row.itemId,
          },
          select: { id: true },
        });
        createdItemIds.push(ci.id);
      }

      return target.id;
    });
  } catch (e) {
    if (e instanceof ChecklistNotFoundError) {
      return { ok: false, formError: 'Checklist not found.' };
    }
    throw e;
  }

  // Search-index sync.
  try {
    await enqueueSearchIndex('checklist', checklistId, 'upsert');
  } catch (e) {
    logger.warn(
      {
        event: 'ai.suggest.enqueueSearchIndex.failed',
        kind: 'checklist',
        checklistId,
        err: (e as Error).message,
      },
      'enqueueSearchIndex failed',
    );
  }
  // One job per new ChecklistItem, not the checklist id (Q-H1). On the append
  // path the existing items' text is unchanged, so they need nothing.
  for (const itemId of createdItemIds) await enqueueEmbed('CHECKLIST_ITEM', itemId);

  try {
    await markAccepted(input.logId, [checklistId]);
  } catch (e) {
    logger.warn(
      { event: 'ai.suggest.markAccepted.failed', logId: input.logId, err: (e as Error).message },
      'markAccepted failed',
    );
  }

  revalidatePath('/checklists');
  revalidatePath(`/checklists/${checklistId}`);
  return { ok: true, data: { checklistId } };
}
