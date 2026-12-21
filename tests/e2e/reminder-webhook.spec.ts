// tests/e2e/reminder-webhook.spec.ts
import { expect, test } from '@playwright/test';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { resetAuth, signIn } from './auth';

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

test.beforeEach(async () => {
  await resetAuth();
});

test.afterAll(async () => {
  await prisma.$disconnect();
});

test('a webhook POST completes the reminder', async ({ page, context }) => {
  await context.clearCookies();
  await signIn(page);

  // The signed-in user exists only after signIn. resetAuth() clears users, so
  // after signIn there is exactly one.
  const user = await prisma.user.findFirstOrThrow();
  const cat = await prisma.category.upsert({
    where: { slug: 'e2e-reminder-webhook' },
    create: { slug: 'e2e-reminder-webhook', name: 'E2E Webhook', sortOrder: 990 },
    update: {},
  });
  const item = await prisma.item.create({ data: { name: 'Water main', categoryId: cat.id } });
  const reminder = await prisma.reminder.create({
    data: {
      title: 'Exercise water main valve',
      recurrence: { kind: 'interval', every: 6, unit: 'month' },
      notifyUserIds: [user.id],
      targets: { create: [{ itemId: item.id, nextDueOn: new Date(Date.UTC(2026, 0, 1)) }] },
    },
  });

  await page.goto(`/reminders/${reminder.id}`);
  await page.getByRole('button', { name: 'Enable webhook' }).click();
  const url = await page.getByLabel('Webhook URL').inputValue();
  expect(url).toMatch(/\/api\/reminders\/hooks\/[A-Za-z0-9_-]{32}$/);

  // Post the PATH, resolved against Playwright's baseURL. A local .env APP_URL
  // pointing at another host would otherwise send this off-box.
  const res = await page.request.post(new URL(url, 'http://placeholder').pathname, {
    data: { notes: 'from e2e' },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toMatchObject({ ok: true, completed: 1 });

  await page.reload();
  await expect(page.getByText(/from e2e/)).toBeVisible();
  await expect(page.getByText(/last used/)).toBeVisible();

  // The header form, through real routing: `hooks` must not be swallowed by
  // `hooks/[token]`, and the header must reach the handler. Same house day, so
  // it reports alreadyCompleted rather than completing twice.
  const token = url.split('/').pop();
  const bearer = await page.request.post('/api/reminders/hooks', {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(bearer.status()).toBe(200);
  expect(await bearer.json()).toMatchObject({ ok: true, alreadyCompleted: true });

  const missing = await page.request.post('/api/reminders/hooks');
  expect(missing.status()).toBe(401);
  expect(missing.headers()['www-authenticate']).toBe('Bearer');
});
