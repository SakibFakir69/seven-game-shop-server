import { describe, expect, it, vi } from 'vitest';

import { SupabaseService } from '../supabase/supabase.service.js';
import { PricingService } from './pricing.service.js';
import {
  RechargeGamesClient,
  type RechargeGamesCatalog,
} from './rechargegames.client.js';

type Row = Record<string, any>;

interface FakeDb {
  suppliers: Row[];
  games: Row[];
  packages: Row[];
  pricing_history: Row[];
  sequence: number;
}

function makeDb(): FakeDb {
  return {
    suppliers: [
      {
        id: 'sup-1',
        name: 'RechargeGames',
        slug: 'rechargegames',
        api_base_url: 'https://api.rechargegame.games',
        is_active: true,
        usdt_rate: 120,
      },
    ],
    games: [
      {
        id: 'game-1',
        name: 'Mobile Legends',
        slug: 'mlbb',
        description: null,
        image_url: null,
        is_active: true,
        is_published: true,
        display_order: 0,
        requires_uid: true,
        requires_server_id: false,
        supplier_id: 'sup-1',
        supplier_game_slug: 'mobile-legends',
        exchange_rate: 120,
        profit_margin: 15,
        pricing_mode: 'AUTO',
        supplier_synced_at: null,
      },
    ],
    packages: [
      {
        id: 'pkg-auto',
        game_id: 'game-1',
        name: '86 Diamonds',
        description: null,
        price: 144,
        selling_price: 165.6,
        currency: 'BDT',
        region: 'global',
        package_identifier: 'legends/global/86 diamonds',
        is_active: true,
        is_published: true,
        display_order: 1,
        supplier_id: 'sup-1',
        supplier_product_id: 'legends/global/86 diamonds',
        supplier_product_key: 'legends/global/86 diamonds',
        supplier_price: 1.2,
        supplier_currency: 'USD',
        exchange_rate: 120,
        profit_margin: 15,
        pricing_mode: 'AUTO',
        supplier_available: true,
        supplier_last_seen_at: null,
        supplier_synced_at: null,
      },
      {
        id: 'pkg-manual',
        game_id: 'game-1',
        name: '172 Diamonds',
        description: null,
        price: 288,
        selling_price: 250,
        currency: 'BDT',
        region: 'global',
        package_identifier: 'legends/global/172 diamonds',
        is_active: true,
        is_published: true,
        display_order: 2,
        supplier_id: 'sup-1',
        supplier_product_id: 'legends/global/172 diamonds',
        supplier_product_key: 'legends/global/172 diamonds',
        supplier_price: 2.4,
        supplier_currency: 'USD',
        exchange_rate: 120,
        profit_margin: 15,
        pricing_mode: 'MANUAL',
        supplier_available: true,
        supplier_last_seen_at: null,
        supplier_synced_at: null,
      },
      {
        id: 'pkg-old',
        game_id: 'game-1',
        name: 'Old Pack',
        description: null,
        price: 120,
        selling_price: 150,
        currency: 'BDT',
        region: 'global',
        package_identifier: 'legends/global/old pack',
        is_active: true,
        is_published: true,
        display_order: 3,
        supplier_id: 'sup-1',
        supplier_product_id: 'legends/global/old pack',
        supplier_product_key: 'legends/global/old pack',
        supplier_price: 1,
        supplier_currency: 'USD',
        exchange_rate: 120,
        profit_margin: 15,
        pricing_mode: 'MANUAL',
        supplier_available: true,
        supplier_last_seen_at: null,
        supplier_synced_at: null,
      },
    ],
    pricing_history: [],
    sequence: 0,
  };
}

/** Minimal chainable Supabase query mock backed by in-memory arrays. */
function createSupabase(db: FakeDb): SupabaseService {
  function from(table: keyof FakeDb) {
    let mode: 'select' | 'insert' | 'update' | 'upsert' = 'select';
    let payload: Row | Row[] | null = null;
    const filters: Array<[string, unknown]> = [];
    const orders: Array<[string, boolean]> = [];

    const tableRows = (): Row[] => {
      const value = db[table];
      return Array.isArray(value) ? value : [];
    };

    const matches = (row: Row) => filters.every(([column, value]) => row[column] === value);

    const apply = (): Row[] => {
      if (mode === 'insert') {
        const items = Array.isArray(payload) ? payload : [payload ?? {}];
        const inserted = items.map((item) => {
          db.sequence += 1;
          const prefix = table === 'games' ? 'game' : table === 'packages' ? 'pkg' : 'row';
          const row: Row = {
            id: `${prefix}-new-${db.sequence}`,
            created_at: '2026-12-20T00:00:00.000Z',
            ...item,
          };
          if (table === 'pricing_history') {
            row.id = `row-${db.sequence}`;
            row.created_at = '2026-12-20T00:00:00.000Z';
          }
          tableRows().push(row);
          return { ...row };
        });
        return inserted;
      }
      if (mode === 'update') {
        const updated: Row[] = [];
        for (const row of tableRows()) {
          if (!matches(row)) continue;
          Object.assign(row, payload as Row);
          updated.push({ ...row });
        }
        return updated;
      }
      if (mode === 'upsert') {
        for (const item of payload as Row[]) {
          const existing = tableRows().find((row) => row.id === item.id);
          if (existing) Object.assign(existing, item);
          else tableRows().push({ ...item });
        }
        return [];
      }
      let list = tableRows()
        .filter(matches)
        .map((row) => ({ ...row }));
      for (const [column, ascending] of [...orders].reverse()) {
        list = list.sort((a, b) => {
          const av = a[column] ?? '';
          const bv = b[column] ?? '';
          if (av === bv) return 0;
          return (av > bv ? 1 : -1) * (ascending ? 1 : -1);
        });
      }
      return list;
    };

    const chain: any = {
      select: () => chain,
      insert: (rows: Row | Row[]) => {
        mode = 'insert';
        payload = rows;
        return chain;
      },
      update: (patch: Row) => {
        mode = 'update';
        payload = patch;
        return chain;
      },
      upsert: (rows: Row | Row[]) => {
        mode = 'upsert';
        payload = Array.isArray(rows) ? rows : [rows];
        return chain;
      },
      eq: (column: string, value: unknown) => {
        filters.push([column, value]);
        return chain;
      },
      order: (column: string, options?: { ascending?: boolean }) => {
        orders.push([column, options?.ascending !== false]);
        return chain;
      },
      single: async () => {
        const rows = apply();
        return rows.length > 0
          ? { data: rows[0], error: null }
          : { data: null, error: { message: 'No rows found' } };
      },
      maybeSingle: async () => {
        const rows = apply();
        return { data: rows[0] ?? null, error: null };
      },
      // oxlint-disable-next-line unicorn/no-thenable -- emulate Supabase's thenable query builder
      then: (onFulfilled: any, onRejected: any) => {
        try {
          return Promise.resolve({ data: apply(), error: null }).then(
            onFulfilled,
            onRejected,
          );
        } catch (error) {
          return Promise.reject(error).then(onFulfilled, onRejected);
        }
      },
    };
    return chain;
  }

  return { client: { from } } as unknown as SupabaseService;
}

const CATALOG: RechargeGamesCatalog = {
  currency: 'USD',
  categories: [
    {
      slug: 'mobile-legends',
      name: 'Mobile Legends',
      kind: 'game',
      inputs: [{ name: 'player_id' }, { name: 'server_id' }],
      groups: [
        {
          slug: 'global',
          products: [
            { name: '86 Diamonds', price: 1.5, product_key: 'legends/global/86 diamonds' },
            { name: '172 Diamonds', price: 2.6, product_key: 'legends/global/172 diamonds' },
            { name: '344 Diamonds', price: 5, product_key: 'legends/global/344 diamonds' },
          ],
        },
      ],
    },
    {
      slug: 'new-game',
      name: 'New Game',
      kind: 'game',
      inputs: [{ name: 'player_id' }],
      groups: [
        {
          slug: 'global',
          products: [{ name: 'Starter Pack', price: 0.99, product_key: 'new-game/global/Starter Pack' }],
        },
      ],
    },
  ],
};

function setup(catalog: RechargeGamesCatalog = CATALOG) {
  const db = makeDb();
  const recharge = {
    isConfigured: () => true,
    fetchCatalog: vi.fn(async () => catalog),
    fetchGame: vi.fn(async () => catalog),
  } as unknown as RechargeGamesClient;
  const service = new PricingService(createSupabase(db), recharge);
  return { db, service, recharge };
}

describe('PricingService package pricing', () => {
  it('decorates packages with cost, suggested price and profit previews', () => {
    const { db, service } = setup();
    const game = db.games[0];
    const pkg = db.packages[0];
    const decorated = service.decoratePackage(pkg, game);

    expect(decorated.supplier_cost_bdt).toBe(144);
    expect(decorated.suggested_selling_price).toBe(165.6);
    expect(decorated.expected_profit_bdt).toBe(21.6);
    expect(decorated.effective_margin_pct).toBe(15);
    expect(decorated.can_auto_calculate).toBe(true);
  });

  it('saves a manual override and records pricing history', async () => {
    const { db, service } = setup();
    const updated = await service.updatePackagePricing(
      'pkg-manual',
      { sellingPrice: 333.33 },
      { id: 'admin-1' },
    );

    expect(updated.selling_price).toBe(333.33);
    expect(updated.pricing_mode).toBe('MANUAL');
    expect(updated.price).toBe(288);
    const stored = db.packages.find((pkg) => pkg.id === 'pkg-manual');
    expect(stored?.selling_price).toBe(333.33);
    const log = db.pricing_history.find((entry) => entry.action === 'selling_price_updated');
    expect(log).toMatchObject({
      game_id: 'game-1',
      package_id: 'pkg-manual',
      source: 'admin',
      actor_id: 'admin-1',
    });
    expect(log?.old_values.sellingPrice).toBe(250);
    expect(log?.new_values.sellingPrice).toBe(333.33);
  });

  it('recalculates from supplier price when auto mode is selected', async () => {
    const { db, service } = setup();
    const updated = await service.updatePackagePricing('pkg-manual', { pricingMode: 'AUTO' });

    expect(updated.pricing_mode).toBe('AUTO');
    expect(updated.selling_price).toBe(331.2);
    expect(updated.price).toBe(288);
    const log = db.pricing_history.find((entry) => entry.action === 'pricing_mode_changed');
    expect(log?.new_values.pricingMode).toBe('AUTO');
    expect(log?.metadata.supplierPrice).toBe(2.4);
  });

  it('validates activation against supplier availability and selling price', async () => {
    const { db, service } = setup();
    const pkg = db.packages.find((row) => row.id === 'pkg-manual');
    if (!pkg) throw new Error('fixture missing');
    pkg.supplier_available = false;
    await expect(service.updatePackagePricing('pkg-manual', { isActive: true })).rejects.toThrow(
      /unavailable/i,
    );

    pkg.supplier_available = true;
    pkg.selling_price = 0;
    await expect(service.updatePackagePricing('pkg-manual', { isActive: true })).rejects.toThrow(
      /greater than 0/i,
    );

    const activated = await service.updatePackagePricing('pkg-manual', {
      sellingPrice: 200,
      isActive: true,
    });
    expect(activated.is_active).toBe(true);
    expect(activated.is_published).toBe(true);
    expect(activated.selling_price).toBe(200);
  });
});

describe('PricingService game settings', () => {
  it('recalculates AUTO packages and never overwrites MANUAL selling prices', async () => {
    const { db, service } = setup();
    await service.setRate(130, { id: 'admin-1' });
    const result = await service.updateGameSettings(
      'game-1',
      { profitMargin: 10 },
      { id: 'admin-1' },
    );

    expect(result.game.exchange_rate).toBeUndefined();
    expect(result.game.profit_margin).toBe(10);

    const auto = result.packages.find((pkg: Row) => pkg.id === 'pkg-auto');
    expect(auto.price).toBe(156);
    expect(auto.selling_price).toBe(171.6);

    const manual = result.packages.find((pkg: Row) => pkg.id === 'pkg-manual');
    expect(manual.price).toBe(312);
    expect(manual.selling_price).toBe(250);

    expect(
      db.pricing_history.some(
        (entry) => entry.action === 'auto_price_recalculated' && entry.package_id === 'pkg-auto',
      ),
    ).toBe(true);
    expect(
      db.pricing_history.some(
        (entry) => entry.action === 'auto_price_recalculated' && entry.package_id === 'pkg-manual',
      ),
    ).toBe(false);
  });
});

describe('PricingService supplier sync', () => {
  it('updates AUTO prices, preserves MANUAL prices, flags discontinued packages and never auto-publishes new games', async () => {
    const { db, service } = setup();

    const summary = await service.syncSupplier({}, { id: 'admin-1' });

    expect(summary.gamesCreated).toBe(1);
    expect(summary.packagesCreated).toBe(2);
    expect(summary.packagesDiscontinued).toBe(1);

    const auto = db.packages.find((pkg) => pkg.id === 'pkg-auto');
    expect(auto?.supplier_price).toBe(1.5);
    expect(auto?.price).toBe(180);
    expect(auto?.selling_price).toBe(207);

    const manual = db.packages.find((pkg) => pkg.id === 'pkg-manual');
    expect(manual?.supplier_price).toBe(2.6);
    expect(manual?.price).toBe(312);
    // Manual override selling price must survive a supplier price change.
    expect(manual?.selling_price).toBe(250);
    expect(manual?.pricing_mode).toBe('MANUAL');

    const old = db.packages.find((pkg) => pkg.id === 'pkg-old');
    expect(old?.supplier_available).toBe(false);
    expect(old?.is_active).toBe(true);

    const importedGame = db.games.find((game) => game.slug === 'new-game');
    expect(importedGame).toBeDefined();
    expect(importedGame?.is_published).toBe(false);
    expect(importedGame?.supplier_id).toBe('sup-1');

    const importedPackage = db.packages.find((pkg) => pkg.game_id === importedGame?.id);
    expect(importedPackage).toMatchObject({
      supplier_product_key: 'new-game/global/Starter Pack',
      is_active: false,
      is_published: false,
      pricing_mode: 'AUTO',
      supplier_available: true,
    });

    const existing = db.games.find((game) => game.id === 'game-1');
    expect(existing?.is_published).toBe(true);
    expect(existing?.supplier_synced_at).toBeTruthy();

    expect(db.pricing_history.some((entry) => entry.action === 'game_imported')).toBe(true);
    expect(db.pricing_history.some((entry) => entry.action === 'package_discovered')).toBe(true);
    expect(db.pricing_history.some((entry) => entry.action === 'package_discontinued')).toBe(true);
    expect(db.pricing_history.some((entry) => entry.action === 'supplier_sync_completed')).toBe(true);
  });

  it('refuses to sync when the API key is not configured', async () => {
    const db = makeDb();
    const recharge = { isConfigured: () => false } as unknown as RechargeGamesClient;
    const service = new PricingService(createSupabase(db), recharge);
    await expect(service.syncSupplier({}, { id: 'admin-1' })).rejects.toThrow(
      /RECHARGEGAME_API_KEY/,
    );
  });
});
