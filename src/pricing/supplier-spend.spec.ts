import { dhakaMonth, lastMonths, summariseSpend } from './supplier-account.service.js';

describe('supplier spend', () => {
  it('uses Bangladesh time for the month', () => {
    expect(dhakaMonth('2026-11-30T19:00:00Z')).toBe('2026-12');
    expect(dhakaMonth('2026-11-30T17:00:00Z')).toBe('2026-11');
  });

  it('lists the last months newest first across a year', () => {
    expect(lastMonths(3, new Date('2026-02-10T00:00:00Z'))).toEqual(['2026-02', '2026-01', '2025-12']);
  });

  it('counts cost and revenue for delivered orders only', () => {
    const rows = [
      { status: 'delivered', amount: 150, cost_price: 120, quantity: 2, pricing_snapshot: { supplierPrice: 0.5 }, supplier_submitted_at: '2026-12-05T10:00:00Z' },
      { status: 'failed', supplier_status: 'failed', amount: 100, cost_price: 80, quantity: 1, pricing_snapshot: { supplierPrice: 0.7 }, supplier_submitted_at: '2026-12-06T10:00:00Z' },
      { status: 'confirmed', amount: 100, cost_price: 80, quantity: 1, supplier_submitted_at: '2026-11-06T10:00:00Z' },
    ];
    const [dec, nov] = summariseSpend(rows, ['2026-12', '2026-11']);
    expect(dec).toEqual({
      month: '2026-12', orders: 2, delivered: 1, failed: 1,
      cost_usdt: 1, cost_bdt: 120, revenue_bdt: 150, profit_bdt: 30,
    });
    expect(nov).toMatchObject({ orders: 1, delivered: 0, cost_bdt: 0 });
  });
});
