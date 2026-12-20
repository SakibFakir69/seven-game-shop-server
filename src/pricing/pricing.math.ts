export type PricingMode = 'AUTO' | 'MANUAL';

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function round4(value: number): number {
  return Math.round((value + Number.EPSILON) * 10000) / 10000;
}

/** Supplier cost converted to BDT using the game's USD/USDT → BDT rate. */
export function supplierCostBdt(
  supplierPrice: number,
  exchangeRate: number,
): number {
  return round2(supplierPrice * exchangeRate);
}

/**
 * Suggested selling price = supplier cost BDT + profit margin (%).
 * The raw (unrounded) conversion is kept until the final currency rounding so
 * tiny supplier prices do not lose precision.
 */
export function suggestedSellingPrice(
  supplierPrice: number,
  exchangeRate: number,
  profitMarginPercent: number,
): number {
  return round2(
    supplierPrice * exchangeRate * (1 + profitMarginPercent / 100),
  );
}

export function profitBdt(
  sellingPrice: number,
  supplierPrice: number,
  exchangeRate: number,
): number {
  return round2(sellingPrice - supplierPrice * exchangeRate);
}

export function numericOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function nearlyEqual(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return a === b;
  return Math.abs(a - b) < 0.005;
}
