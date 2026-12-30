import { describe, expect, it } from 'vitest';
import { isFkViolation, isUniqueViolation } from './db-errors';

// tests/integration/db-client.test.ts checks both against real Postgres errors.

/** ZenStack 3 ORMError: the driver's SQLSTATE is on `dbErrorCode`. */
function ormError(dbErrorCode?: string) {
  return Object.assign(new Error('Failed to execute query'), {
    name: 'ORMError',
    reason: 'db-query-error',
    dbErrorCode,
  });
}

describe('isFkViolation', () => {
  it('detects both SQLSTATEs Postgres uses', () => {
    expect(isFkViolation(ormError('23001'))).toBe(true);
    expect(isFkViolation(ormError('23503'))).toBe(true);
  });

  it('does not fire on anything else', () => {
    // A unique-constraint violation must NOT be reported as an FK violation —
    // the caller would tell the user about links that do not exist.
    for (const err of [ormError('23505'), ormError(), new Error('network down'), null, 'x']) {
      expect(isFkViolation(err)).toBe(false);
    }
  });
});

describe('isUniqueViolation', () => {
  it('detects SQLSTATE 23505', () => {
    expect(isUniqueViolation(ormError('23505'))).toBe(true);
  });

  it('does not fire on anything else', () => {
    for (const err of [ormError('23001'), ormError(), new Error('network down'), null, 'x']) {
      expect(isUniqueViolation(err)).toBe(false);
    }
  });
});
