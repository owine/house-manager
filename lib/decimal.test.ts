import { describe, expect, it } from 'vitest';
import { toDecimal } from './decimal';

describe('toDecimal', () => {
  it('converts numbers and strings, zero included', () => {
    expect(toDecimal(249.99).toString()).toBe('249.99');
    expect(toDecimal('32.50').toFixed(2)).toBe('32.50');
    expect(toDecimal(0).toString()).toBe('0');
  });

  it('keeps null (clear) and undefined (leave alone) apart', () => {
    expect(toDecimal(null)).toBeNull();
    expect(toDecimal(undefined)).toBeUndefined();
  });
});
