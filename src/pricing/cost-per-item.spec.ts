import { describe, expect, it } from 'vitest';

import { createFakeSupabase, type Row } from '../testing/fake-supabase.js';
import { PricingService } from './pricing.service.js';
import { supplierCostBdt } from './pricing.math.js';

// Cost per item = RechargeGames price (USDT) × the admin's USDT → BDT rate.
// The selling price is always typed by hand and never derived from it.
function setup(rate: number | null) {
  const db: Record<string, Row[]> = {
    suppliers: [{ id: 'sup', slug: 'rechargegames', usdt_rate: rate }],
    games: [{ id: 'g1', name: 'Free Fire', slug: 'free-fire', supplier_id: 'sup', is_active: true }],
    packages: [
      { id: 'p1', game_id: 'g1', name: '100 Diamonds', supplier_id: 'sup', supplier_product_key: 'k1', supplier_price: 0.95, price: 0, selling_price: 130, supplier_available: true, is_active: true, is_published: true },
      { id: 'p2', game_id: 'g1', name: '520 Diamonds', supplier_id: 'sup', supplier_product_key: 'k2', supplier_price: 4.7, price: 0, selling_price: 0, supplier_available: true, is_active: true, is_published: true },
    ],
    pricing_audit_logs: [],
    activity_logs: [],
    pricing_history: [],
  };
  const service = new PricingService(createFakeSupabase(db) as any, {} as any);
  return { db, service };
}

describe('cost per item', () => {
  it('is the USDT price times the rate, to the paisa', () => {
    expect(supplierCostBdt(0.95, 125)).toBe(118.75);
    expect(supplierCostBdt(4.7, 125.5)).toBe(589.85);
  });

  it('is shown on each package, with profit against the hand-typed price', () => {
    const { service } = setup(125);
    const pkg = service.decoratePackage(
      { supplier_price: 0.95, selling_price: 130 },
      { exchange_rate: 125 },
    );
    expect(pkg.supplier_cost_bdt).toBe(118.75);
    expect(pkg.expected_profit_bdt).toBe(11.25);
    expect(pkg.suggested_selling_price).toBeNull();
  });

  it('is unknown, not free, until a rate is set', () => {
    const { service } = setup(null);
    const pkg = service.decoratePackage({ supplier_price: 0.95, selling_price: 130 }, { exchange_rate: null });
    expect(pkg.supplier_cost_bdt).toBeNull();
    expect(pkg.expected_profit_bdt).toBeNull();
  });

  it('is stored on every package when the rate changes, and selling prices stay as typed', async () => {
    const { db, service } = setup(null);
    await service.setRate(125, { id: 'admin-1' } as any);
    const [p1, p2] = db.packages;
    expect(p1.price).toBe(118.75);
    expect(p2.price).toBe(587.5);
    expect(p1.selling_price).toBe(130);
    expect(p2.selling_price).toBe(0);
  });
});
