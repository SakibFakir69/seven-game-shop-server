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
  const catalog = {
    currency: 'USDT',
    categories: [
      { slug: 'mobile-legends', name: 'Mobile Legends', kind: 'topup', productCount: 2, inputs: [{ name: 'player_id' }, { name: 'server_id' }], groups: MLBB_GROUPS },
    ],
  };
  const recharge = {
    isConfigured: () => true,
    fetchGame: async () => catalog,
    fetchCatalog: async () => catalog,
    fetchIndex: async () => catalog,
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

  it('lists the supplier regions and which ones are on', async () => {
    const { service } = setup(['philippines']);
    const result = await service.supplierRegions('g1');
    expect(result.supplierError).toBeNull();
    expect(result.regions.map((r) => [r.region, r.kind, r.defaultOn, r.enabled])).toEqual([
      ['indonesia', 'foreign', false, false],
      ['philippines', 'foreign', false, true],
    ]);
  });

  it('switches a region on, imports it, and lists the imported packages', async () => {
    const { db, service } = setup();
    const result = await service.setRegionEnabled('g1', 'Indonesia ', true);
    expect(db.games[0].extra_regions).toEqual(['indonesia']);
    expect(db.packages).toHaveLength(1);
    expect(result.regions.find((r) => r.region === 'indonesia')).toMatchObject({ enabled: true, localPackages: 1 });
  });

  it('switches a default region off and hides its packages without a sync', async () => {
    const { db, service } = setup();
    db.packages.push({
      id: 'p1', game_id: 'g1', name: '100 Diamonds', region: 'bangladesh',
      supplier_product_key: 'topup/mobile-legends/bangladesh/100 Diamonds',
      is_active: true, is_published: true, supplier_available: true, selling_price: 120,
    });
    await service.setRegionEnabled('g1', 'bangladesh', false);
    expect(db.games[0].disabled_regions).toEqual(['bangladesh']);
    const pkg = db.packages[0];
    expect(isSellablePackage(pkg, { extra: [], disabled: ['bangladesh'] })).toBe(false);
    await service.setRegionEnabled('g1', 'bangladesh', true);
    expect(db.games[0].disabled_regions).toEqual([]);
  });

  it('lists supplier games with the shop game each is linked to', async () => {
    const { service } = setup();
    const result = await service.supplierGames();
    expect(result.data).toEqual([
      expect.objectContaining({ slug: 'mobile-legends', name: 'Mobile Legends', linkedTo: { id: 'g1', name: 'MLBB' } }),
    ]);
  });

  it('links a game to a supplier game, requires the zone id, and imports', async () => {
    const { db, service } = setup(['indonesia']);
    db.games.push({ id: 'g2', name: 'ML Copy', slug: 'ml-copy', is_active: true, is_published: true });
    await expect(service.linkSupplierGame('g2', 'mobile-legends')).rejects.toThrow(/already linked to MLBB/);

    db.games[0].supplier_game_slug = null;
    db.games[0].supplier_id = null;
    const result = await service.linkSupplierGame('g1', 'Mobile-Legends');
    expect(db.games[0]).toMatchObject({ supplier_game_slug: 'mobile-legends', supplier_id: 'sup', requires_server_id: true });
    expect(result.syncError).toBeNull();
    expect(db.packages).toHaveLength(1);
  });

  it('unlinks a game without syncing', async () => {
    const { db, service } = setup();
    const result = await service.linkSupplierGame('g1', null);
    expect(db.games[0]).toMatchObject({ supplier_game_slug: null, supplier_id: null });
    expect(result.sync).toBeNull();
  });

  it('saves a margin without a USDT rate and prices it once the rate is set', async () => {
    const { db, service } = setup(['indonesia']);
    await service.syncSupplier({ gameId: 'g1' });
    db.suppliers[0].usdt_rate = null;
    db.packages[0].selling_price = 0;
    await service.updateGameSettings('g1', { profitMargin: 10 } as any);
    expect(db.games[0].profit_margin).toBe(10);
    expect(db.packages[0].selling_price).toBe(0);

    await service.setRate(120);
    expect(db.packages[0].selling_price).toBe(198);
  });

  it('recalculates every auto price and profit in bulk after a margin change', async () => {
    const { db, service } = setup(['indonesia']);
    await service.syncSupplier({ gameId: 'g1' });
    const result = await service.updateGameSettings('g1', { profitMargin: 20 } as any);
    const pkg = result.packages[0];
    expect(pkg.supplier_cost_bdt).toBe(180);
    expect(pkg.selling_price).toBe(216);
    expect(pkg.expected_profit_bdt).toBe(36);
    expect(db.packages[0].selling_price).toBe(216);
  });

  it('applies the margin only to switched-on regions, and prices unpriced packages', async () => {
    const { db, service } = setup(['indonesia']);
    await service.syncSupplier({ gameId: 'g1' });
    db.packages.push({
      id: 'off', game_id: 'g1', name: '86 Diamonds', region: 'philippines',
      supplier_product_key: 'topup/mobile-legends/philippines/86 Diamonds',
      supplier_price: 1.6, selling_price: 0, pricing_mode: 'AUTO', is_active: false,
    });
    db.packages.push({
      id: 'manual0', game_id: 'g1', name: '172 Diamonds', region: 'indonesia',
      supplier_product_key: 'topup/mobile-legends/indonesia/172 Diamonds',
      supplier_price: 3, selling_price: 0, pricing_mode: 'MANUAL', is_active: false,
    });
    await service.updateGameSettings('g1', { profitMargin: 10 } as any);
    const byId = (id: string) => db.packages.find((p) => p.id === id)!;
    expect(byId('off').selling_price).toBe(0);
    expect(byId('manual0')).toMatchObject({ selling_price: 396, pricing_mode: 'AUTO' });

    await service.setRegionEnabled('g1', 'philippines', true);
    expect(byId('off').selling_price).toBe(211.2);
  });
});
