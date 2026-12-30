// Deliberately imports nothing, and reads the *shape* of an error rather than
// using `instanceof ORMError`: a bundle or a pnpm tree can hold two copies of a
// package, and a check against the other copy's class silently returns false.

/**
 * Postgres SQLSTATEs for foreign-key violations.
 *
 * pg18 emits `23001` (restrict_violation) for RESTRICT-mode FKs where earlier
 * versions emitted `23503` (foreign_key_violation). Both are treated the same
 * here — the caller only cares that a dependent row blocked the write.
 */
const FK_VIOLATION_SQLSTATES: readonly unknown[] = ['23001', '23503'];

/** The driver's SQLSTATE, which ZenStack's ORMError carries on `dbErrorCode`. */
function sqlStateOf(err: unknown): unknown {
  return typeof err === 'object' && err !== null
    ? (err as { dbErrorCode?: unknown }).dbErrorCode
    : undefined;
}

/**
 * True when a write failed because a foreign key blocked it.
 *
 * Callers use this to convert an exception into a structured result (e.g.
 * "this vendor still has links") rather than letting it escape a server action,
 * which must never throw.
 */
export function isFkViolation(err: unknown): boolean {
  return FK_VIOLATION_SQLSTATES.includes(sqlStateOf(err));
}

/** True when a write lost to an existing row on a unique index or constraint. */
export function isUniqueViolation(err: unknown): boolean {
  return sqlStateOf(err) === '23505';
}
