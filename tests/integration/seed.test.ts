import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SYSTEM_AUTO_COMPLETE_USER_ID } from '@/lib/reminders/system-user';
import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

// Production's web container runs `tsx prisma/seed.ts` on every boot, against
// the real database. Run as a subprocess because the flag is the whole point.

let ctx: IntegrationContext;

beforeAll(async () => {
  ctx = await setupIntegration();
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

function seed(...args: string[]) {
  execFileSync('pnpm', ['exec', 'tsx', 'prisma/seed.ts', ...args], {
    env: { ...process.env, DATABASE_URL: ctx.stack.databaseUrl },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
}

async function counts() {
  const p = ctx.prisma;
  return {
    systems: await p.system.count(),
    items: await p.item.count(),
    parts: await p.part.count(),
    partLinks: await p.partLink.count(),
  };
}

it('writes only the categories and the system user by default', async () => {
  seed();

  expect(await ctx.prisma.category.count()).toBe(9);
  expect(
    await ctx.prisma.user.findUnique({ where: { id: SYSTEM_AUTO_COMPLETE_USER_ID } }),
  ).not.toBeNull();
  expect(await counts()).toEqual({ systems: 0, items: 0, parts: 0, partLinks: 0 });
}, 60_000);

it('adds the demo rows with --demo, and a later default run leaves them alone', async () => {
  seed('--demo');
  expect(await counts()).toEqual({ systems: 1, items: 1, parts: 3, partLinks: 2 });

  // A database seeded before the flag existed holds these rows. The user's
  // edits and deletions must now survive a restart.
  await ctx.prisma.part.update({
    where: { id: 'seed-part-air-filter' },
    data: { name: 'My own filter' },
  });
  await ctx.prisma.part.delete({ where: { id: 'seed-part-generic-a19' } });
  seed();

  const parts = await ctx.prisma.part.findMany({ orderBy: { id: 'asc' } });
  expect(parts.map((p) => p.name)).toEqual(['My own filter', 'Kitchen can light bulb']);
}, 60_000);
