import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

// Regression test for the hand-edited migration invariants on the multi-target
// and vendor-link tables. Prisma 7.8 cannot model `NULLS NOT DISTINCT` in
// `@@unique`, and the parent/link XOR is enforced by a raw CHECK constraint.
// If anyone regenerates these migrations with `prisma migrate dev` (or
// `db push`) without preserving the raw SQL, the duplicate-rejection /
// exclusivity guarantees would silently disappear. This test introspects the
// live schema produced by `setupIntegration()` (which runs `prisma migrate
// deploy` against a fresh database) and asserts both invariants are present.

let ctx: IntegrationContext;

beforeAll(async () => {
  ctx = await setupIntegration();
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

describe('migration invariants', () => {
  describe('NULLS NOT DISTINCT on target unique indexes', () => {
    // The reminder and service-record indexes were renamed when `partId`
    // became a third parent column. Both carry an explicit `map:` on their
    // `@@unique` because Prisma's default name for the service-record one
    // (`service_record_targets_serviceRecordId_itemId_systemId_partId_key`)
    // is 65 bytes — over Postgres's 63-byte identifier limit, where it would
    // be truncated silently and disagree with the name Prisma expects.
    //
    // `warranty_targets` and `incoming_email_targets` keep their original
    // names and two-column shape: parts are deliberately not targetable by
    // warranties or inbound email.
    const indexNames = [
      'sr_targets_record_item_system_part_key',
      'warranty_targets_warrantyId_itemId_systemId_key',
      'incoming_email_targets_incomingEmailId_itemId_systemId_key',
      'reminder_targets_reminder_item_system_part_key',
      'part_links_partId_itemId_systemId_key',
    ];

    for (const name of indexNames) {
      it(`${name} uses NULLS NOT DISTINCT`, async () => {
        const rows = await ctx.prisma.$queryRaw<Array<{ indexdef: string }>>`
          SELECT indexdef FROM pg_indexes WHERE indexname = ${name}
        `;
        expect(rows).toHaveLength(1);
        expect(rows[0].indexdef).toMatch(/NULLS NOT DISTINCT/i);
      });
    }
  });

  describe('XOR CHECK constraints exist', () => {
    // reminder_targets uses the relaxed `at_most_one` variant (chores may
    // own a single both-NULL standalone row); the other three still
    // enforce strict XOR.
    const constraints = [
      'service_record_targets_parent_xor',
      'warranty_targets_parent_xor',
      'reminder_targets_parent_at_most_one',
      'item_vendors_link_xor',
      'system_vendors_link_xor',
      'part_links_parent_xor',
      'IncomingEmailTarget_parent_xor',
      'Attachment_storage_xor_link',
      'Attachment_file_metadata_required',
    ];

    for (const constraint of constraints) {
      it(`${constraint} is present`, async () => {
        const rows = await ctx.prisma.$queryRaw<Array<{ conname: string }>>`
          SELECT conname FROM pg_constraint WHERE conname = ${constraint}
        `;
        expect(rows).toHaveLength(1);
      });
    }
  });

  // The operator class is the part that goes missing quietly: with the default
  // `vector_l2_ops` the index still exists, but `<=>` (cosine) queries cannot
  // use it and fall back to a sequential scan.
  it('the embeddings index is ivfflat with the cosine operator class', async () => {
    const rows = await ctx.prisma.$queryRaw<Array<{ am: string; opclass: string }>>`
      SELECT am.amname AS am, oc.opcname AS opclass
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_am am ON am.oid = c.relam
      JOIN pg_opclass oc ON oc.oid = i.indclass[0]
      WHERE c.relname = 'embeddings_embedding_cosine_idx'
    `;
    expect(rows).toEqual([{ am: 'ivfflat', opclass: 'vector_cosine_ops' }]);
  });
});
