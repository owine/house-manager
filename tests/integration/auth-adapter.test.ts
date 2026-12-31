import type { NextAuthConfig } from 'next-auth';
import type { Adapter } from 'next-auth/adapters';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { type IntegrationContext, setupIntegration, teardownIntegration } from './helpers';

// Sign-in runs @auth/prisma-adapter, written for Prisma's own client, on top of
// ours. This drives the config lib/auth.ts really passes to Auth.js.

let config: NextAuthConfig;
vi.mock('next-auth', () => ({
  default: vi.fn((c: NextAuthConfig) => {
    config = c;
    return { handlers: {}, auth: vi.fn() };
  }),
}));
vi.mock('@/lib/env', () => ({
  getEnv: () => ({
    AUTH_SECRET: 'x'.repeat(32),
    AUTH_OIDC_ISSUER: 'https://idp.example.com',
    AUTH_OIDC_CLIENT_ID: 'id',
    AUTH_OIDC_CLIENT_SECRET: 'secret',
  }),
}));

let ctx: IntegrationContext;

beforeAll(async () => {
  ctx = await setupIntegration();
  await import('@/lib/auth');
}, 180_000);

afterAll(async () => {
  await teardownIntegration(ctx);
});

it('signs a new user in, extends the session, and signs out', async () => {
  const adapter = config.adapter as Required<Adapter>;
  const expires = new Date('2030-01-02T03:04:05.678Z');

  expect(await adapter.getUserByEmail('new@example.com')).toBeNull();
  const user = await adapter.createUser({
    id: 'ignored',
    email: 'new@example.com',
    name: 'New',
    emailVerified: null,
  });
  await adapter.linkAccount({
    userId: user.id,
    type: 'oidc',
    provider: 'authelia',
    providerAccountId: 'sub-1',
  });
  const key = { provider: 'authelia', providerAccountId: 'sub-1' };
  expect(await adapter.getUserByAccount(key)).toMatchObject({ id: user.id, role: 'MEMBER' });
  expect(await adapter.getUserByAccount({ ...key, providerAccountId: 'other' })).toBeNull();

  await config.events?.createUser?.({ user });
  expect((await adapter.getUser(user.id)) as unknown).toMatchObject({ oidcSub: 'sub-1' });

  await adapter.createSession({ sessionToken: 'keep', userId: user.id, expires });
  await adapter.createSession({ sessionToken: 'tok', userId: user.id, expires });
  expect(await adapter.getSessionAndUser('tok')).toMatchObject({
    session: { sessionToken: 'tok', expires },
    user: { id: user.id, email: 'new@example.com' },
  });
  const later = new Date('2031-01-01T00:00:00Z');
  await adapter.updateSession({ sessionToken: 'tok', expires: later });
  expect((await adapter.getSessionAndUser('tok'))?.session.expires).toEqual(later);

  await adapter.deleteSession('tok');
  expect(await adapter.getSessionAndUser('tok')).toBeNull();
  expect((await adapter.getSessionAndUser('keep'))?.session.expires).toEqual(expires);
});
