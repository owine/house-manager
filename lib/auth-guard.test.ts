import { beforeEach, describe, expect, it, vi } from 'vitest';

// The real `redirect()` throws NEXT_REDIRECT to abort rendering. The mock throws
// too, so a guard that forgot to stop after redirecting would still be caught by
// the "never returns" assertions below rather than falling through.
class RedirectSignal extends Error {
  constructor(readonly url: string) {
    super(`redirect:${url}`);
  }
}

vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => {
    throw new RedirectSignal(url);
  }),
}));

let session: unknown = null;
vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => session) }));

const { requireAdmin, requireUser } = await import('./auth-guard');

async function redirectOf(p: Promise<unknown>): Promise<string> {
  const err = await p.then(
    () => {
      throw new Error('expected a redirect, but the guard returned');
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(RedirectSignal);
  return (err as RedirectSignal).url;
}

beforeEach(() => {
  session = null;
});

describe('requireUser', () => {
  it('redirects to sign-in with no session', async () => {
    expect(await redirectOf(requireUser())).toBe('/api/auth/signin');
  });

  it('redirects to sign-in for a session whose user has no id', async () => {
    session = { user: { name: 'ghost' } };
    expect(await redirectOf(requireUser())).toBe('/api/auth/signin');
  });

  it('returns the session for a signed-in user', async () => {
    session = { user: { id: 'u1', role: 'MEMBER' } };
    await expect(requireUser()).resolves.toBe(session);
  });
});

describe('requireAdmin', () => {
  it('redirects to sign-in, not home, with no session', async () => {
    expect(await redirectOf(requireAdmin())).toBe('/api/auth/signin');
  });

  it('redirects a non-admin to /', async () => {
    session = { user: { id: 'u1', role: 'MEMBER' } };
    expect(await redirectOf(requireAdmin())).toBe('/');
  });

  it('redirects a user with no role to /', async () => {
    session = { user: { id: 'u1' } };
    expect(await redirectOf(requireAdmin())).toBe('/');
  });

  it('returns the session for an admin', async () => {
    session = { user: { id: 'u1', role: 'ADMIN' } };
    await expect(requireAdmin()).resolves.toBe(session);
  });
});
