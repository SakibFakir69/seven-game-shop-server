import { createFakeSupabase, type Row } from '../testing/fake-supabase.js';
import { isGameLive, pickBangladeshGroups, PricingService } from './pricing.service.js';
import type { RechargeGamesClient } from './rechargegames.client.js';

describe('pickBangladeshGroups', () => {
  const group = (slug: string, name = slug) => ({ slug, name, products: [] });

  it('keeps Bangladesh and global groups, never other countries', () => {
    const groups = [group('sg', 'Singapore'), group('bd', 'Bangladesh'), group('global')];
    expect(pickBangladeshGroups(groups).map((g) => g.slug)).toEqual(['bd', 'global']);
  });

  it('keeps global or region-less groups when there is no BD group', () => {
    const groups = [group('id', 'Indonesia'), group('global', 'Global'), { products: [] }];
    expect(pickBangladeshGroups(groups).map((g) => g.slug)).toEqual(['global', undefined]);
  });

  it('keeps nothing when only other countries are offered', () => {
    expect(pickBangladeshGroups([group('my', 'Malaysia'), group('ph', 'Philippines')])).toEqual([]);
  });
});

describe('isGameLive', () => {
  it('needs both flags', () => {
    expect(isGameLive({ is_active: true, is_published: true })).toBe(true);
    expect(isGameLive({ is_active: true, is_published: false })).toBe(false);
    expect(isGameLive({ is_active: false, is_published: true })).toBe(false);
  });
});

function setup(categories: Row[], game: Row = {}) {
  const db: Record<string, Row[]> = {
    suppliers: [{ id: 'sup', slug: 'rechargegames', usdt_rate: 100 }],
    games: [
      {
        id: 'g1',
        name: 'Free Fire',
        slug: 'free-fire',
        supplier_id: 'sup',
        supplier_game_slug: 'free-fire',
        profit_margin: 10,
        pricing_mode: 'AUTO',
        is_active: true,
        is_published: true,
        image_url: null,
        ...game,
      },
    ],
    packages: [],
    pricing_history: [],
  };
  const catalog = { currency: 'USDT', categories };
  const recharge = {
    isConfigured: () => true,
    fetchGame: async () => catalog,
    fetchCatalog: async () => catalog,
  } as unknown as RechargeGamesClient;
  return { db, service: new PricingService(createFakeSupabase(db), recharge) };
}

describe('PricingService Bangladesh-only sync', () => {
  it('imports BD and global packages only, priced with the global USDT rate', async () => {
    const { db, service } = setup([
      {
        slug: 'free-fire',
        image: 'https://cdn.example.com/ff.png',
        groups: [
          { slug: 'bd', products: [{ name: '100 Diamonds', product_key: 'ff-bd-100', price: 1 }] },
          { slug: 'id', name: 'Indonesia', products: [{ name: '100 Diamonds', product_key: 'ff-id-100', price: 0.8 }] },
          { slug: 'global', name: 'Global', products: [{ name: 'Weekly', product_key: 'ff-gl-w', price: 2 }] },
        ],
      },
    ]);

    await service.syncSupplier({}, null);

    expect(db.packages.map((p) => p.supplier_product_key)).toEqual(['ff-bd-100', 'ff-gl-w']);
    expect(db.packages[0]).toMatchObject({ price: 100, selling_price: 110, region: 'bd', is_active: false });
    expect(db.games[0].image_url).toBe('https://cdn.example.com/ff.png');
  });

  it('imports new games switched off and skips games with nothing for Bangladesh', async () => {
    const { db, service } = setup([
      { slug: 'new-game', name: 'New Game', groups: [{ slug: 'bd', products: [{ name: 'Pack', product_key: 'ng-1', price: 2 }] }] },
      { slug: 'foreign', name: 'Foreign', groups: [{ slug: 'jp', name: 'Japan', products: [{ name: 'Pack', product_key: 'fo-1', price: 2 }] }] },
    ]);

    await service.syncSupplier({}, null);

    const imported = db.games.find((g) => g.slug === 'new-game');
    expect(imported).toMatchObject({ is_active: false, is_published: false });
    expect(db.games.some((g) => g.slug === 'foreign')).toBe(false);
  });

  it('withdraws packages a game no longer sells in Bangladesh', async () => {
    const { db, service } = setup([
      { slug: 'free-fire', groups: [{ slug: 'id', name: 'Indonesia', products: [{ name: 'Pack', product_key: 'ff-id', price: 1 }] }] },
    ]);
    db.packages.push({
      id: 'p-old', game_id: 'g1', name: 'Old', supplier_id: 'sup', supplier_product_key: 'ff-old',
      supplier_available: true, is_active: true, is_published: true, selling_price: 100, pricing_mode: 'MANUAL',
    });

    const summary = await service.syncSupplier({}, null);

    expect(summary.packagesDiscontinued).toBe(1);
    expect(db.packages.find((p) => p.id === 'p-old')?.supplier_available).toBe(false);
    expect(db.packages.some((p) => p.supplier_product_key === 'ff-id')).toBe(false);
  });
});

describe('PricingService only prices live games', () => {
  it('refuses margin changes and package edits for an inactive game', async () => {
    const { db, service } = setup([], { is_active: false, is_published: false });
    db.packages.push({ id: 'p1', game_id: 'g1', name: 'Pack', supplier_price: 1, selling_price: 0, pricing_mode: 'AUTO', is_active: false });

    await expect(service.updateGameSettings('g1', { profitMargin: 20 })).rejects.toThrow(/Activate this game/);
    await expect(service.updatePackagePricing('p1', { isActive: true })).rejects.toThrow(/Activate this game/);
    // Switching a package off still works.
    await expect(service.updatePackagePricing('p1', { isActive: false })).resolves.toBeTruthy();
  });

  it('rejects a USDT rate out of range', async () => {
    const { service } = setup([]);
    await expect(service.setRate(0)).rejects.toThrow(/USDT rate/);
    await expect(service.setRate(5000)).rejects.toThrow(/USDT rate/);
  });
});
