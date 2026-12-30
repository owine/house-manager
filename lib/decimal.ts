import { Decimal } from 'decimal.js';

/**
 * Money on its way into a `@db.Decimal` column, whose input type is `Decimal`
 * only. `undefined` (leave alone) and `null` (clear) pass through unchanged,
 * because an update treats them differently.
 */
export function toDecimal<T extends number | string | null | undefined>(
  value: T,
): Decimal | Extract<T, null | undefined> {
  return value === null || value === undefined
    ? (value as Extract<T, null | undefined>)
    : new Decimal(value);
}
