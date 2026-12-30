import { createHash } from 'node:crypto';
import { prisma } from '@/lib/db';
import { getHouseTimezone } from '@/lib/house-profile/queries';
import { getLogger } from '@/lib/logger';
import { startOfDayUtc } from '@/lib/time/tz';
import type { EmbeddingEntityType } from '@/lib/zenstack/models';
import {
  canonicalizeAttachment,
  canonicalizeChecklistItem,
  canonicalizeItem,
  canonicalizeNote,
  canonicalizePart,
  canonicalizeServiceRecord,
  canonicalizeWarranty,
} from './canonicalize';
import { chunkText, estimateTokens } from './chunk';
import { embedTexts, VOYAGE_DIMENSIONS } from './voyage';

const log = getLogger('embedding.orchestrator');

export type EmbedEntityOptions = {
  /** When true, replace existing rows even if the content hash matches. */
  force?: boolean;
};

export type EmbedEntityResult = {
  status: 'embedded' | 'unchanged' | 'deleted' | 'skipped';
  chunkCount?: number;
};

/**
 * Build canonical text, embed it via Voyage, and upsert the resulting
 * chunks into the `embeddings` table for one entity. Idempotent: if the
 * canonical-text SHA-256 hash matches what's already stored, the call is
 * a no-op and returns `{ status: 'unchanged' }` (unless `force: true`).
 *
 * When an entity row doesn't exist (or is archived, where archive semantics
 * tell us to drop embeddings), this clears any orphan rows and returns
 * `{ status: 'deleted' }`.
 *
 * All vector writes go through `$executeRaw` with an explicit `::vector(1024)`
 * cast because an `Unsupported` column can't be the target of a
 * `createMany`. The transaction wraps the delete + per-chunk insert so a
 * partial failure doesn't leave stale rows.
 */
export async function embedEntity(
  entityType: EmbeddingEntityType,
  entityId: string,
  opts: EmbedEntityOptions = {},
): Promise<EmbedEntityResult> {
  const canonical = await buildCanonical(entityType, entityId);

  // Deleted / archived / unknown entity → wipe its embeddings.
  if (canonical === null) {
    const deleted = await prisma.embedding.deleteMany({
      where: { entityType, entityId },
    });
    if (deleted.count > 0) {
      log.info({ entityType, entityId, count: deleted.count }, 'embed: tombstoned');
    }
    return { status: 'deleted' };
  }

  if (canonical.trim().length === 0) {
    // Nothing useful to embed — equivalent to a tombstone.
    await prisma.embedding.deleteMany({ where: { entityType, entityId } });
    return { status: 'skipped' };
  }

  const contentHash = sha256(canonical);

  if (!opts.force) {
    const existing = await prisma.embedding.findFirst({
      where: { entityType, entityId },
      select: { contentHash: true },
    });
    if (existing && existing.contentHash === contentHash) {
      return { status: 'unchanged' };
    }
  }

  const chunks = chunkText(canonical);
  if (chunks.length === 0) {
    await prisma.embedding.deleteMany({ where: { entityType, entityId } });
    return { status: 'skipped' };
  }

  const embeddings = await embedTexts(chunks, { inputType: 'document' });
  if (embeddings.length !== chunks.length) {
    throw new Error(`Voyage returned ${embeddings.length} embeddings for ${chunks.length} chunks`);
  }
  for (const emb of embeddings) {
    if (emb.length !== VOYAGE_DIMENSIONS) {
      throw new Error(`Voyage returned ${emb.length}-dim embedding; expected ${VOYAGE_DIMENSIONS}`);
    }
  }

  await prisma.$transaction(async (tx) => {
    await tx.embedding.deleteMany({ where: { entityType, entityId } });
    for (const [i, text] of chunks.entries()) {
      const emb = embeddings[i];
      if (!emb) throw new Error(`missing embedding at index ${i}`);
      const id = cuid();
      const vectorLiteral = `[${Array.from(emb).join(',')}]`;
      await tx.$executeRaw`
        INSERT INTO embeddings (id, "entityType", "entityId", "chunkIndex", text, embedding, "tokenCount", "contentHash", "createdAt")
        VALUES (${id}, ${entityType}::"EmbeddingEntityType", ${entityId}, ${i}, ${text}, ${vectorLiteral}::vector(1024), ${estimateTokens(text)}, ${contentHash}, NOW())
      `;
    }
  });

  log.info(
    { entityType, entityId, chunkCount: chunks.length, totalChars: canonical.length },
    'embed: stored',
  );
  return { status: 'embedded', chunkCount: chunks.length };
}

/**
 * The hash `embedEntity` would store for this entity right now, or null when it
 * would store nothing (gone, archived, opted out, or blank text). DB reads only,
 * no Voyage call, which is what lets embed.backfill find stale rows cheaply.
 */
export async function currentContentHash(
  entityType: EmbeddingEntityType,
  entityId: string,
): Promise<string | null> {
  const canonical = await buildCanonical(entityType, entityId);
  if (canonical === null || canonical.trim().length === 0) return null;
  return sha256(canonical);
}

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

// Minimal cuid-ish ID generator for inserted rows. Using crypto.randomUUID
// would also work but keeps the existing cuid-style id format consistent
// with the rest of the schema. The schema's default `cuid()` runs in the
// client at insert time but `$executeRaw` bypasses that.
function cuid(): string {
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 10);
  return `c${t}${r}`;
}

/**
 * Every list read here needs an `orderBy`: the text is hashed, and a changed
 * hash means a paid re-embed. Ids are cuids, so they ascend in creation order.
 */
async function buildCanonical(
  entityType: EmbeddingEntityType,
  entityId: string,
): Promise<string | null> {
  switch (entityType) {
    case 'ITEM': {
      const item = await prisma.item.findUnique({
        where: { id: entityId },
        select: {
          name: true,
          archivedAt: true,
          location: true,
          manufacturer: true,
          model: true,
          purchaseDate: true,
          purchasePrice: true,
          metadata: true,
          notes: true,
          category: { select: { name: true } },
          system: { select: { name: true } },
        },
      });
      if (!item || item.archivedAt) return null;
      return canonicalizeItem({
        name: item.name,
        category: item.category,
        system: item.system,
        location: item.location,
        manufacturer: item.manufacturer,
        model: item.model,
        purchaseDate: item.purchaseDate,
        purchasePrice: item.purchasePrice,
        metadata: (item.metadata as Record<string, unknown>) ?? {},
        notes: item.notes,
      });
    }
    case 'NOTE': {
      const note = await prisma.note.findUnique({
        where: { id: entityId },
        select: {
          title: true,
          body: true,
          createdAt: true,
          item: { select: { name: true } },
        },
      });
      if (!note) return null;
      const parent = note.item != null ? { kind: 'item' as const, name: note.item.name } : null;
      return canonicalizeNote({
        title: note.title,
        body: note.body,
        parent,
        // createdAt is an instant; sliced as-is, a note written after 7pm
        // Chicago was embedded as created TOMORROW. Only those evening notes'
        // text (and contentHash) changed with this, so embed.backfill
        // re-embedded just them.
        createdOn: startOfDayUtc(note.createdAt, await getHouseTimezone()),
      });
    }
    case 'SERVICE_RECORD': {
      const sr = await prisma.serviceRecord.findUnique({
        where: { id: entityId },
        select: {
          summary: true,
          performedOn: true,
          cost: true,
          notes: true,
          vendor: { select: { name: true } },
          targets: {
            orderBy: { id: 'asc' },
            select: {
              item: { select: { name: true } },
              system: { select: { name: true } },
              part: { select: { name: true } },
            },
          },
        },
      });
      if (!sr) return null;
      return canonicalizeServiceRecord({
        summary: sr.summary,
        performedOn: sr.performedOn,
        cost: sr.cost,
        notes: sr.notes,
        vendor: sr.vendor,
        targets: sr.targets,
      });
    }
    case 'CHECKLIST_ITEM': {
      // NOTE: ChecklistItem has no `rationale` column. The AI's one-line rationale
      // (proposedChecklistItemSchema) is shown in the suggestion UI and then
      // discarded on save -- it is never persisted. Selecting it here threw
      // PrismaClientValidationError ("Unknown field `rationale`"), so checklist
      // items have never been embedded at all. Left as an optional field on
      // ChecklistItemForCanonical in case the column is ever added.
      const ci = await prisma.checklistItem.findUnique({
        where: { id: entityId },
        select: {
          title: true,
          completedAt: true,
          checklist: { select: { name: true } },
          item: { select: { name: true } },
        },
      });
      if (!ci) return null;
      return canonicalizeChecklistItem({
        title: ci.title,
        completed: ci.completedAt !== null,
        checklist: ci.checklist,
        item: ci.item,
      });
    }
    case 'WARRANTY': {
      const w = await prisma.warranty.findUnique({
        where: { id: entityId },
        select: {
          provider: true,
          policyNumber: true,
          coverage: true,
          startsOn: true,
          endsOn: true,
          cost: true,
          targets: {
            orderBy: { id: 'asc' },
            select: {
              item: { select: { name: true } },
              system: { select: { name: true } },
            },
          },
        },
      });
      if (!w) return null;
      return canonicalizeWarranty({
        provider: w.provider,
        policyNumber: w.policyNumber,
        coverage: w.coverage,
        startsOn: w.startsOn,
        endsOn: w.endsOn,
        cost: w.cost,
        targets: w.targets,
      });
    }
    case 'ATTACHMENT': {
      const a = await prisma.attachment.findUnique({
        where: { id: entityId },
        select: {
          filename: true,
          extractedText: true,
          aiIndexable: true,
          incomingEmailId: true,
          serviceRecordId: true,
          item: { select: { name: true } },
          warranty: { select: { provider: true } },
          serviceRecord: { select: { summary: true } },
          note: { select: { title: true } },
          part: { select: { name: true } },
        },
      });
      if (!a) return null;
      if (a.aiIndexable === false) return null; // user opted out
      // Back in the inbox (its drafted record was deleted): untriaged sender
      // content again, so tombstone it. Same rule as SOURCE_IS_LIVE.
      if (a.incomingEmailId !== null && a.serviceRecordId === null) return null;
      // Nothing enforces that this ladder covers every parent FK — a missing
      // branch just yields `parent: null`, and canonicalizeAttachment omits the
      // line silently. Adding a parent type to lib/attachments/schema.ts means
      // adding a rung here too.
      const parent =
        a.item != null
          ? { kind: 'item', name: a.item.name }
          : a.serviceRecord != null
            ? { kind: 'serviceRecord', name: a.serviceRecord.summary }
            : a.warranty != null
              ? { kind: 'warranty', name: a.warranty.provider }
              : a.note != null
                ? { kind: 'note', name: a.note.title }
                : a.part != null
                  ? { kind: 'part', name: a.part.name }
                  : null;
      return canonicalizeAttachment({
        filename: a.filename,
        extractedText: a.extractedText,
        parent,
      });
    }
    case 'PART': {
      // Every field below is read by `canonicalizePart` — including
      // `metadata` (the spec, the whole point of embedding a part) and
      // `links` (parent names, denormalized into the text). A canonicalizer
      // that reads a column this select omits is silently inert; that
      // already happened once in this repo.
      const p = await prisma.part.findUnique({
        where: { id: entityId },
        select: {
          name: true,
          kind: true,
          archivedAt: true,
          location: true,
          manufacturer: true,
          model: true,
          sku: true,
          typicalCost: true,
          metadata: true,
          notes: true,
          links: {
            orderBy: { id: 'asc' },
            select: {
              item: { select: { name: true } },
              system: { select: { name: true } },
            },
          },
        },
      });
      // Archived parts drop their embeddings, same as items. (Search keeps
      // archived rows indexed; Ask deliberately does not answer from them.)
      if (!p || p.archivedAt) return null;
      const parentNames: string[] = [];
      for (const l of p.links) {
        if (l.item) parentNames.push(l.item.name);
        if (l.system) parentNames.push(l.system.name);
      }
      return canonicalizePart({
        name: p.name,
        kind: p.kind,
        location: p.location,
        manufacturer: p.manufacturer,
        model: p.model,
        sku: p.sku,
        // `String()`, not a cast: the pg adapter hands back a Prisma `Decimal`
        // object, and `fmtMoney`'s `Number.isFinite` check silently drops it
        // (it is neither a number nor a string). Verified against a seeded row.
        typicalCost: p.typicalCost,
        metadata: p.metadata,
        notes: p.notes,
        parentNames,
      });
    }
    default: {
      const _exhaustive: never = entityType;
      throw new Error(`Unknown EmbeddingEntityType: ${_exhaustive}`);
    }
  }
}
