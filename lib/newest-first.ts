/**
 * Sorts newest day first, ties by id.
 *
 * For lists nested in another record and ordered by a RELATED record's field.
 * ZenStack 3.10.5 leaves such a key out of the `jsonb_agg` that builds the nested
 * list, so an `orderBy` there is lost or survives only by luck of the query plan.
 * Ordering by the nested row's own columns, or at the top level, works.
 */
export function newestFirst<T extends { id: string }>(rows: T[], dayOf: (row: T) => Date): T[] {
  return rows.toSorted((a, b) => dayOf(b).getTime() - dayOf(a).getTime() || (a.id < b.id ? -1 : 1));
}
