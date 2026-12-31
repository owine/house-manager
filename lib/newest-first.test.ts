import { describe, expect, it } from 'vitest';
import { newestFirst } from './newest-first';

const row = (id: string, day: string) => ({ id, day: new Date(`${day}T00:00:00Z`) });
const sorted = (rows: ReturnType<typeof row>[]) => newestFirst(rows, (r) => r.day).map((r) => r.id);

describe('newestFirst', () => {
  it('puts the newest day first, whatever the ids say', () => {
    expect(
      sorted([row('a', '2026-01-01'), row('c', '2026-03-01'), row('b', '2026-02-01')]),
    ).toEqual(['c', 'b', 'a']);
  });

  it('breaks ties by id, whichever order the rows arrive in', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((id) => row(id, '2026-01-01'));
    expect(sorted([a, b, c])).toEqual(['a', 'b', 'c']);
    expect(sorted([c, b, a])).toEqual(['a', 'b', 'c']);
  });

  it('leaves the input alone', () => {
    const rows = [row('a', '2026-01-01'), row('b', '2026-02-01')];
    newestFirst(rows, (r) => r.day);
    expect(rows.map((r) => r.id)).toEqual(['a', 'b']);
  });
});
