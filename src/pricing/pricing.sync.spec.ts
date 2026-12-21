import { createFakeSupabase, type Row } from '../testing/fake-supabase.js';
import { PricingService } from './pricing.service.js';
import type { RechargeGamesClient } from './rechargegames.client.js';

const PRODUCT = { name: '100 Diamonds', product_key: 'k1', price: 1 };

function setup(
  options: { pkg?: Row; games?: Row[]; categories?: Row[] } = {},
) {
  const db: Record<string, Row[]> = {
    suppliers: [{ id: 'sup', slug: 'rechargegames' }],
    games: options.games ?? [
      {
        id: 'g1',
        name: 'Free Fire',
        slug: 'free-fire',
        supplier_id: 'sup',
        supplier_game_slug: 'free-fire',
        exchange_rate: 100,
        profit_margin: 10,
        pricing_mode: 'AUTO',
        is_active: true,
        is_published: true,
      },
    ],
    packages: [
      {
        id: 'p1',
        game_id: 'g1',
        name: '100 Diamonds',
        supplier_id: 'sup',
        supplier_product_id: 'k1',
        supplier_product_key: 'k1',
        supplier_price: 1,
        price: 100,
        selling_price: 110,
        pricing_mode: 'MANUAL',
        supplier_available: true,
        is_active: true,
        is_published: true,
        ...options.pkg,
      },
    ],
    pricing_history: [],
  };
  const catalog = { currency: 'USD', categories: options.categories ?? [] };
  const recharge = {
    isConfigured: () => true,
    fetchGame: async () => catalog,
    fetchCatalog: async () => catalog,
  } as unknown as RechargeGamesClient;
  const service = new PricingService(createFakeSupabase(db), recharge);
  return { db, service, pkg: db.packages[0] };
}

const freeFire = (products: Row[]) => [{ slug: 'free-fire', products }];

describe('PricingService sync: manual packages below cost', () => {
  it('stops selling a manual package when the new cost exceeds its price', async () => {
    const { db, service, pkg } = setup({ categories: freeFire([{ ...PRODUCT, price: 2 }]) });

    const summary = await service.syncSupplier({ gameId: 'g1' });

    expect(pkg).toMatchObject({ price: 200, selling_price: 110, is_active: false, is_published: false });
    expect(summary.packagesBelowCost).toBe(1);
    expect(db.pricing_history.some((row) => row.action === 'package_deactivated_below_cost')).toBe(true);
  });

  it('keeps a manual package that was already priced below cost on purpose', async () => {
    const { service, pkg } = setup({
      pkg: { selling_price: 90 },
      categories: freeFire([{ ...PRODUCT, price: 2 }]),
    });

    await service.syncSupplier({ gameId: 'g1' });

    expect(pkg.is_active).toBe(true);
  });

  it('keeps a manual package that still covers the new cost', async () => {
    const { service, pkg } = setup({ categories: freeFire([{ ...PRODUCT, price: 1.05 }]) });

    await service.syncSupplier({ gameId: 'g1' });

    expect(pkg).toMatchObject({ price: 105, is_active: true });
  });
});

describe('PricingService exchange rate change', () => {
  it('stops selling a manual package that the new rate pushes below cost', async () => {
    const { db, service, pkg } = setup();
    // Only the package side effects matter here, not the response shape.
    vi.spyOn(service, 'getGamePricing').mockResolvedValue({} as never);

    await service.updateGameSettings('g1', { exchangeRate: 150 });

    expect(pkg).toMatchObject({ price: 150, selling_price: 110, is_active: false, is_published: false });
    expect(db.pricing_history.some((row) => row.action === 'package_deactivated_below_cost')).toBe(true);
  });
});

describe('PricingService sync: unreliable supplier catalogs', () => {
  it('keeps packages available when the supplier returns no products', async () => {
    const { service, pkg } = setup({ categories: freeFire([]) });

    const summary = await service.syncSupplier({ gameId: 'g1' });

    expect(pkg.supplier_available).toBe(true);
    expect(summary.errors.join()).toMatch(/no products/i);
  });

  it('refuses a response for a different game', async () => {
    const { db, service, pkg } = setup({ categories: [{ slug: 'other', products: [PRODUCT] }] });

    await expect(service.syncSupplier({ gameId: 'g1' })).rejects.toMatchObject({ status: 400 });

    expect(db.games[0].supplier_game_slug).toBe('free-fire');
    expect(pkg.supplier_available).toBe(true);
    expect(db.packages).toHaveLength(1);
  });

  it('does not relink a game that is linked to another supplier game', async () => {
    const { db, service } = setup({ categories: freeFire([PRODUCT]) });
    db.games[0].supplier_game_slug = 'free-fire-global';

    await service.syncSupplier({});

    expect(db.games).toHaveLength(1);
    expect(db.games[0].supplier_game_slug).toBe('free-fire-global');
  });
});

describe('PricingService full sync: removed games', () => {
  it('marks packages unavailable when the supplier drops the whole game', async () => {
    const { db, service, pkg } = setup({ categories: [{ slug: 'mlbb', products: [{ ...PRODUCT, product_key: 'm1' }] }] });

    const summary = await service.syncSupplier({});

    expect(pkg.supplier_available).toBe(false);
    expect(summary.packagesDiscontinued).toBe(1);
    expect(db.pricing_history.some((row) => row.action === 'package_discontinued' && row.package_id === 'p1')).toBe(true);
  });

  it('matches supplier games regardless of slug casing', async () => {
    const { service, pkg } = setup({ categories: [{ slug: 'Free-Fire', products: [PRODUCT] }] });

    await service.syncSupplier({});

    expect(pkg.supplier_available).toBe(true);
  });

  it('changes nothing when the whole catalog is empty', async () => {
    const { service, pkg } = setup({ categories: [] });

    await expect(service.syncSupplier({})).rejects.toMatchObject({ status: 400 });
    expect(pkg.supplier_available).toBe(true);
  });
});

describe('PricingService.updatePackagePricing without a supplier price', () => {
  const pkg = { pricing_mode: 'AUTO', supplier_price: null };

  it('allows turning the package off', async () => {
    const { service, pkg: row } = setup({ pkg });

    await service.updatePackagePricing('p1', { pricingMode: 'AUTO', isActive: false });

    expect(row).toMatchObject({ is_active: false, is_published: false, selling_price: 110 });
  });

  it('still refuses to turn the package on', async () => {
    const { service } = setup({ pkg: { ...pkg, is_active: false } });

    await expect(service.updatePackagePricing('p1', { isActive: true })).rejects.toMatchObject({ status: 400 });
  });
});
