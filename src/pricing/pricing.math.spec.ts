import { describe, expect, it } from 'vitest';

import {
  nearlyEqual,
  numericOrNull,
  profitBdt,
  round2,
  suggestedSellingPrice,
  supplierCostBdt,
} from './pricing.math.js';

describe('pricing math', () => {
  it('converts supplier price to BDT with the game exchange rate', () => {
    expect(supplierCostBdt(1.99, 122.5)).toBe(243.78);
    expect(supplierCostBdt(10, 120)).toBe(1200);
  });

  it('calculates suggested selling price from cost plus profit margin', () => {
    expect(suggestedSellingPrice(1.99, 122.5, 15)).toBe(280.34);
    expect(suggestedSellingPrice(10, 120, 20)).toBe(1440);
    expect(suggestedSellingPrice(5, 100, 0)).toBe(500);
  });

  it('computes profit in BDT', () => {
    expect(profitBdt(280.34, 1.99, 122.5)).toBe(36.56);
    expect(profitBdt(100, 1, 120)).toBe(-20);
  });

  it('rounds currency values to two decimals', () => {
    expect(round2(10.005)).toBe(10.01);
    expect(round2(10.004)).toBe(10);
  });

  it('parses numeric database values safely', () => {
    expect(numericOrNull('122.5')).toBe(122.5);
    expect(numericOrNull(0)).toBe(0);
    expect(numericOrNull(null)).toBeNull();
    expect(numericOrNull('')).toBeNull();
    expect(numericOrNull('not-a-number')).toBeNull();
  });

  it('compares money values with cent tolerance', () => {
    expect(nearlyEqual(100, 100.004)).toBe(true);
    expect(nearlyEqual(100, 100.01)).toBe(false);
    expect(nearlyEqual(null, null)).toBe(true);
    expect(nearlyEqual(null, 0)).toBe(false);
  });
});
