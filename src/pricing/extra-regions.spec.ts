import { describe, expect, it } from 'vitest';

import { createFakeSupabase, type Row } from '../testing/fake-supabase.js';
import { isSellablePackage, packageRegion } from './package-region.js';
import { GamesService } from '../games/games.service.js';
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




  it('imports new packages with no selling price, costed with the USDT rate', async () => {
    const { db, service } = setup(['indonesia']);
    await service.updateGameSettings('g1', { profitMargin: 20 } as any).catch(() => null);
    await service.syncSupplier({ gameId: 'g1' });
    expect(db.packages[0]).toMatchObject({ selling_price: 0, price: 180, pricing_mode: 'MANUAL' });
  });

  it('never changes a selling price on sync, a rate change or a margin save', async () => {
    const { db, service } = setup(['indonesia']);
    await service.syncSupplier({ gameId: 'g1' });
    db.packages[0].selling_price = 250;
    db.packages[0].pricing_mode = 'AUTO';
    await expect(service.updateGameSettings('g1', { profitMargin: 50 } as any)).rejects.toThrow(/Margin pricing is turned off/);
    await service.setRate(130);
    await service.syncSupplier({ gameId: 'g1' });
    expect(db.packages[0]).toMatchObject({ selling_price: 250, price: 195 });
  });

  it('takes a hand-entered price and shows cost and profit', async () => {
    const { db, service } = setup(['indonesia']);
    await service.syncSupplier({ gameId: 'g1' });
    const id = db.packages[0].id;
    await expect(service.updatePackagePricing(id, { pricingMode: 'AUTO' } as any)).rejects.toThrow(/Margin pricing is turned off/);
    await service.updatePackagePricing(id, { sellingPrice: 200, isActive: true } as any);
    const detail = await service.getGamePricing('g1');
    expect(detail.packages[0]).toMatchObject({
      selling_price: 200,
      supplier_cost_bdt: 180,
      expected_profit_bdt: 20,
      is_active: true,
    });
  });

  it('adds a new game from RechargeGames, switched off, with its packages unpriced', async () => {
    const { db, service } = setup();
    db.games = [];
    MLBB_GROUPS.push({ slug: 'global', products: [{ name: '50 Diamonds', price: 1, product_key: 'topup/mobile-legends/global/50 Diamonds' }] });
    try {
      const result = await service.importSupplierGame('mobile-legends');
      expect(result.syncError).toBeNull();
      expect(db.games).toHaveLength(1);
      expect(db.games[0]).toMatchObject({
        name: 'Mobile Legends',
        slug: 'mobile-legends',
        supplier_game_slug: 'mobile-legends',
        supplier_id: 'sup',
        is_active: false,
        is_published: false,
        requires_server_id: true,
      });
      // A switched-off game gets no packages until it is turned on.
      expect(db.packages).toHaveLength(0);

      const games = new GamesService(createFakeSupabase(db), service);
      const activated = await games.setActive(db.games[0].id, true);
      expect(activated).toMatchObject({ is_active: true, packages_imported: 1, sync_error: null });
      expect(db.packages).toHaveLength(1);
      expect(db.packages[0]).toMatchObject({ game_id: db.games[0].id, selling_price: 0, is_active: false, price: 120 });

      // Still hidden from customers until a package is priced and on.
      expect(await games.findActive()).toHaveLength(0);
      await expect(games.findBySlug('mobile-legends')).rejects.toThrow(/Game not found/);
      Object.assign(db.packages[0], { selling_price: 150, is_active: true, is_published: true, supplier_available: true });
      expect((await games.findActive()).map((g: any) => g.slug)).toEqual(['mobile-legends']);
      expect((await games.findBySlug('mobile-legends')).packages).toHaveLength(1);
    } finally {
      MLBB_GROUPS.pop();
    }
  });

  it('refuses to add a supplier game twice', async () => {
    const { service } = setup();
    await expect(service.importSupplierGame('mobile-legends')).rejects.toThrow(/already added as MLBB/);
  });

  it('refuses when a shop game already uses that slug', async () => {
    const { db, service } = setup();
    db.games[0].supplier_game_slug = null;
    await expect(service.importSupplierGame('mobile-legends')).rejects.toThrow(/Link it from Pricing instead/);
  });

  it('brings no supplier packages into a switched-off game', async () => {
    const { db, service } = setup();
    Object.assign(db.games[0], { is_active: false, is_published: false });
    MLBB_GROUPS.push({ slug: 'global', products: [{ name: '50 Diamonds', price: 1, product_key: 'topup/mobile-legends/global/50 Diamonds' }] });
    try {
      const summary = await service.syncSupplier({ gameId: 'g1' });
      expect(summary.skippedInactive).toBe(1);
      expect(db.packages).toHaveLength(0);
    } finally {
      MLBB_GROUPS.pop();
    }
  });

  it('adds a gift card with no player ID, and a subscription that takes an account login', async () => {
    const { db, service } = setup();
    db.games = [];
    const catalog = {
      currency: 'USDT',
      categories: [
        { slug: 'steam-us', name: 'Steam US', kind: 'giftcard', inputs: [], groups: [] },
        { slug: 'crunchyroll', name: 'Crunchyroll', kind: 'topup', inputs: [{ name: 'account_email' }, { name: 'account_password' }], groups: [] },
      ],
    };
    (service as any).recharge.fetchGame = async () => catalog;

    await service.importSupplierGame('steam-us');
    expect(db.games[0]).toMatchObject({ slug: 'steam-us', requires_uid: false, requires_server_id: false });

    await service.importSupplierGame('crunchyroll');
    expect(db.games[1]).toMatchObject({ slug: 'crunchyroll', requires_uid: false, requires_account: true });

    // Unlinked from RechargeGames, it is no longer a subscription.
    await service.linkSupplierGame(db.games[1].id, null);
    expect(db.games[1]).toMatchObject({ supplier_game_slug: null, requires_account: false });
  });
});
