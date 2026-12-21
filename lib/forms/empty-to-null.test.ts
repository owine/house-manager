import { describe, expect, it } from 'vitest';
import { emptyToNull } from './empty-to-null';

describe('emptyToNull', () => {
  it("turns '' into null, so an emptied form field clears its column", () => {
    expect(emptyToNull({ a: '', b: 'x' })).toEqual({ a: null, b: 'x' });
  });

  it('keeps an omitted key omitted, so Prisma leaves that column alone', () => {
    const out = emptyToNull({ a: 'x' } as { a: string; b?: string });
    expect('b' in out).toBe(false);
  });

  it('passes through every non-empty value unchanged, falsy ones included', () => {
    const tags: string[] = [];
    const out = emptyToNull({ n: 0, f: false, u: undefined, z: null, s: ' ', tags });
    expect(out).toEqual({ n: 0, f: false, u: undefined, z: null, s: ' ', tags });
    expect(out.tags).toBe(tags);
  });
});
