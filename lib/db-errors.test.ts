import { describe, expect, it } from 'vitest';
import { extractSqlState, isFkViolation, isUniqueViolation } from './db-errors';

// No @prisma/client import: these fixtures are plain objects matching the real
// error shapes, so this file runs without `prisma generate` having been run.

// The fixtures below are the REAL error shapes observed against pg18, captured
// by deleting a vendor that still has an ItemVendor link. Keeping both versions
// here is the point of this file: the integration suite only ever exercises
// whichever adapter is currently installed, so a shape change on a minor bump
// is invisible until CI breaks. These make it a unit-test failure instead.

/** @prisma/adapter-pg 7.9.0: P2039, no `cause`, SQLSTATE nested under `meta`. */
function pg79RestrictError() {
  return {
    name: 'PrismaClientKnownRequestError',
    code: 'P2039',
    clientVersion: '7.9.0',
    message: 'Database error. Code: `23001`.',
    meta: {
      modelName: 'Vendor',
      driverAdapterError: {
        name: 'DriverAdapterError',
        cause: {
          originalCode: '23001',
          kind: 'postgres',
          code: '23001',
          severity: 'ERROR',
          message:
            'update or delete on table "vendors" violates RESTRICT setting of foreign key constraint "item_vendors_vendorId_fkey" on table "item_vendors"',
        },
      },
    },
  };
}

/** @prisma/adapter-pg <= 7.8.0: raw driver error, SQLSTATE on `cause`. */
function pg78RestrictError() {
  const err = new Error('DriverAdapterError');
  (err as unknown as { cause: unknown }).cause = {
    kind: 'postgres',
    code: '23001',
    message: 'violates RESTRICT setting of foreign key constraint',
  };
  return err;
}

describe('extractSqlState', () => {
  it('reads the SQLSTATE from the 7.9.0 meta.driverAdapterError shape', () => {
    expect(extractSqlState(pg79RestrictError())).toBe('23001');
  });

  it('reads the SQLSTATE from the <=7.8.0 cause shape', () => {
    expect(extractSqlState(pg78RestrictError())).toBe('23001');
  });

  it('returns undefined when there is no SQLSTATE anywhere', () => {
    expect(extractSqlState(new Error('boom'))).toBeUndefined();
    expect(extractSqlState(null)).toBeUndefined();
    expect(extractSqlState(undefined)).toBeUndefined();
    expect(extractSqlState('a string')).toBeUndefined();
    expect(extractSqlState({ cause: { code: 42 } })).toBeUndefined();
  });
});

describe('isFkViolation', () => {
  it('detects a RESTRICT violation on 7.9.0', () => {
    expect(isFkViolation(pg79RestrictError())).toBe(true);
  });

  it('detects a RESTRICT violation on <=7.8.0', () => {
    expect(isFkViolation(pg78RestrictError())).toBe(true);
  });

  it('detects the 23503 SQLSTATE emitted by pre-pg18 servers', () => {
    expect(isFkViolation({ cause: { code: '23503' } })).toBe(true);
  });

  it("detects Prisma's own P2003 mapping", () => {
    expect(isFkViolation({ code: 'P2003', clientVersion: '7.9.0' })).toBe(true);
  });

  it('does not fire on unrelated database errors', () => {
    // A unique-constraint violation must NOT be reported as an FK violation —
    // the caller would tell the user about links that do not exist.
    expect(isFkViolation({ cause: { code: '23505' } })).toBe(false);
    expect(isFkViolation({ code: 'P2025', clientVersion: '7.9.0' })).toBe(false);
  });

  it('does not fire on a non-database error', () => {
    expect(isFkViolation(new Error('network down'))).toBe(false);
    expect(isFkViolation(null)).toBe(false);
  });
});

/** ZenStack 3 ORMError: the driver's SQLSTATE is on `dbErrorCode`. */
function zenstackError(dbErrorCode: string) {
  return Object.assign(new Error('Failed to execute query'), {
    name: 'ORMError',
    reason: 'db-query-error',
    dbErrorCode,
  });
}

describe('ZenStack error shape', () => {
  it('reads the SQLSTATE from dbErrorCode', () => {
    expect(extractSqlState(zenstackError('23001'))).toBe('23001');
    expect(isFkViolation(zenstackError('23001'))).toBe(true);
  });
});

describe('isUniqueViolation', () => {
  it('detects P2002 and SQLSTATE 23505', () => {
    expect(isUniqueViolation({ code: 'P2002' })).toBe(true);
    expect(isUniqueViolation(zenstackError('23505'))).toBe(true);
  });

  it('ignores other failures', () => {
    expect(isUniqueViolation(zenstackError('23001'))).toBe(false);
    expect(isUniqueViolation({ code: 'P2025' })).toBe(false);
    expect(isUniqueViolation(new Error('boom'))).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
  });
});
