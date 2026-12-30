import { inspect } from 'node:util';
import { sql } from '@zenstackhq/orm/helpers';
import { Client, types } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDbClient } from '@/lib/db-client';
import { isFkViolation, isUniqueViolation } from '@/lib/db-errors';
import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

// What lib/db-client.ts adds around ZenStack and `pg`. Each of these failed, or
// would only have shown up in production, with the libraries' own defaults.

let ctx: IntegrationContext;
const originalTz = process.env.TZ;

beforeAll(async () => {
  ctx = await setupIntegration();
}, 180_000);

afterAll(async () => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
  await teardownIntegration(ctx);
});

describe('timestamps and dates are read as UTC', () => {
  it.each(['UTC', 'America/Chicago', 'Asia/Tokyo'])('with the server in %s', async (tz) => {
    process.env.TZ = tz;
    // A fresh client each time: the very first query has to be right.
    const db = createDbClient(ctx.stack.databaseUrl);
    try {
      const rows = await db.$queryRaw<{ ts: Date; day: Date; none: Date | null }[]>`
        SELECT '2026-07-15 01:02:03.456'::timestamp AS ts, '2026-07-14'::date AS day, NULL::date AS none
      `;
      expect(rows[0].ts.toISOString()).toBe('2026-07-15T01:02:03.456Z');
      expect(rows[0].day.toISOString()).toBe('2026-07-14T00:00:00.000Z');
      expect(rows[0].none).toBeNull();

      // Through the ORM, written and read back, at the top level and nested.
      const receivedAt = new Date('2026-07-15T01:02:03.456Z');
      const endsOn = new Date('2026-07-14T00:00:00Z');
      const system = await db.system.create({
        data: {
          name: `S ${tz}`,
          archivedAt: receivedAt,
          installDate: endsOn,
          warrantyTargets: {
            create: [{ warranty: { create: { provider: 'P', startsOn: endsOn, endsOn } } }],
          },
        },
      });
      const read = await db.system.findUniqueOrThrow({
        where: { id: system.id },
        include: { warrantyTargets: { include: { warranty: true } } },
      });
      expect(read.archivedAt).toEqual(receivedAt);
      expect(read.installDate).toEqual(endsOn);
      expect(read.warrantyTargets[0].warranty.endsOn).toEqual(endsOn);
    } finally {
      await db.$disconnect();
    }
  });

  it("leaves pg's process-wide parsers alone, for pg-boss and the health probe", () => {
    process.env.TZ = 'America/Chicago';
    const parse = types.getTypeParser(types.builtins.TIMESTAMP);
    expect((parse('2026-07-15 01:00:00') as unknown as Date).toISOString()).toBe(
      '2026-07-15T06:00:00.000Z',
    );
  });
});

describe('database errors', () => {
  const SECRET = 'do-not-print-me';
  const everythingPrinted = (err: unknown) =>
    inspect(err, { depth: 10, showHidden: true }) + JSON.stringify(err);

  it('carry the SQLSTATE but none of the values, for a query', async () => {
    const data = { email: `${SECRET}@example.com` };
    await ctx.prisma.user.create({ data });
    const err = await ctx.prisma.user.create({ data }).catch((e: unknown) => e);
    expect(isUniqueViolation(err)).toBe(true);
    expect(isFkViolation(err)).toBe(false);
    expect(everythingPrinted(err)).toContain('users_email_key');
    expect(everythingPrinted(err)).not.toContain(SECRET);
  });

  it('nor when the client rejects the arguments itself', async () => {
    const data = { email: `${SECRET}@example.com`, name: 42 as unknown as string };
    const err = await ctx.prisma.user.create({ data }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(everythingPrinted(err)).not.toContain(SECRET);
  });

  it('and for raw SQL, inside a transaction, which still rolls back', async () => {
    const err = await ctx.prisma
      .$transaction(async (tx) => {
        await tx.system.create({ data: { name: 'rolled back' } });
        await tx.$executeRaw`INSERT INTO accounts (id, "userId", type, provider, "providerAccountId")
          VALUES ('a', ${SECRET}, 'oidc', 'p', 'x')`;
      })
      .catch((e: unknown) => e);
    expect(isFkViolation(err)).toBe(true);
    expect(everythingPrinted(err)).not.toContain(SECRET);
    expect(await ctx.prisma.system.count({ where: { name: 'rolled back' } })).toBe(0);
  });
});

it('survives Postgres dropping an idle connection', async () => {
  const uncaught = vi.fn();
  process.on('uncaughtException', uncaught);
  const db = createDbClient(ctx.stack.databaseUrl);
  const admin = new Client({ connectionString: ctx.stack.databaseUrl });
  await admin.connect();
  try {
    const [{ pid }] = await db.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    await admin.query('SELECT pg_terminate_backend($1)', [pid]);
    await vi.waitFor(async () => {
      const { rowCount } = await admin.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [
        pid,
      ]);
      expect(rowCount).toBe(0);
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const [after] = await db.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    expect(after.pid).not.toBe(pid);
    expect(uncaught).not.toHaveBeenCalled();
  } finally {
    process.off('uncaughtException', uncaught);
    await admin.end();
    await db.$disconnect();
  }
});

it('composes nested raw SQL fragments with their parameters', async () => {
  const kinds = ['a', 'b'];
  const filter = sql`x = ANY(${kinds}::text[])`;
  const rows = await ctx.prisma.$queryRaw<{ x: string }[]>`
    SELECT x FROM (VALUES ('a'), ('b'), ('c')) AS t(x) WHERE ${filter} AND x <> ${'a'}
  `;
  expect(rows).toEqual([{ x: 'b' }]);
});
