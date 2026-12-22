import { describe, expect, it } from 'vitest';

import { createFakeSupabase, type Row } from '../testing/fake-supabase.js';
import { isSellablePackage, packageRegion } from './package-region.js';
import { PricingService } from './pricing.service.js';
import type { RechargeGamesClient } from './rechargegames.client.js';

const MLBB_GROUPS = [
  { slug: 'indonesia', products: [{ name: '86 Diamonds', price: 1.5, product_key: 'topup/mobile-legends/indonesia/86 Diamonds' }] },
  { slug: 'philippines', products: [{ name: '86 Diamonds', price: 1.6, product_key: 'topup/mobile-legends/philippines/86 Diamonds' }] },
];

function setup(extraRegions: string[] = []) {
  const db: Record<string, Row[]> = {
    suppliers: [{ id: 'sup', slug: 'rechargegames', usdt_rate: 120 }],
    games: [
      {
        id: 'g1', name: 'MLBB', slug: 'mobile-legends', supplier_id: 'sup', supplier_game_slug: 'mobile-legends',
        profit_margin: 10, pricing_mode: 'AUTO', is_active: true, is_published: true, extra_regions: extraRegions,
      },
    ],
    packages: [],
    pricing_history: [],
  };
  const catalog = { currency: 'USDT', categories: [{ slug: 'mobile-legends', groups: MLBB_GROUPS }] };
  const recharge = {
    isConfigured: () => true,
    fetchGame: async () => catalog,
    fetchCatalog: async () => catalog,
  } as unknown as RechargeGamesClient;
  return { db, service: new PricingService(createFakeSupabase(db), recharge) };
}

describe('extra regions per game', () => {
  it('reads the region from the key format topup/<game>/<region>/<product>', () => {
    expect(packageRegion({ supplier_product_key: 'topup/mobile-legends/indonesia/86 Diamonds' })).toBe('indonesia');
    expect(isSellablePackage({ supplier_product_key: 'topup/mobile-legends/indonesia/86 Diamonds' })).toBe(false);
    expect(isSellablePackage({ supplier_product_key: 'topup/mobile-legends/indonesia/86 Diamonds' }, ['indonesia'])).toBe(true);
    expect(isSellablePackage({ supplier_product_key: 'topup/free-fire/bangladesh/100 Diamonds' })).toBe(true);
  });

  it('imports nothing for a game sold only in other countries', async () => {
    const { db, service } = setup();
    await service.syncSupplier({ gameId: 'g1' });
    expect(db.packages).toHaveLength(0);
  });

  it('imports an allowed region and nothing else', async () => {
    const { db, service } = setup(['indonesia']);
    await service.syncSupplier({ gameId: 'g1' });
    expect(db.packages.map((p) => p.supplier_product_key)).toEqual(['topup/mobile-legends/indonesia/86 Diamonds']);
  });

  it('lists the supplier regions and which ones are sold', async () => {
    const { service } = setup(['philippines']);
    const result = await service.supplierRegions('g1');
    expect(result.supplierError).toBeNull();
    expect(result.regions.map((r) => [r.region, r.kind, r.sold, r.allowedByAdmin])).toEqual([
      ['indonesia', 'foreign', false, false],
      ['philippines', 'foreign', true, true],
    ]);
  });

  it('saves extra regions and syncs the game', async () => {
    const { db, service } = setup();
    const result = await service.setExtraRegions('g1', ['Indonesia ', 'indonesia']);
    expect(db.games[0].extra_regions).toEqual(['indonesia']);
    expect(result.extraRegions).toEqual(['indonesia']);
    expect(db.packages).toHaveLength(1);
  });
});
