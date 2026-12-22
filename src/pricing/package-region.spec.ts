import { describe, expect, it } from 'vitest';

import { createFakeSupabase } from '../testing/fake-supabase.js';
import { PackagesService } from '../packages/packages.service.js';
import { isSellablePackage, regionVerdict } from './package-region.js';
import { pickBangladeshGroups } from './pricing.service.js';

describe('package region', () => {
  it.each([
    [{ region: 'Bangladesh', name: '86 Diamonds' }, true],
    [{ region: 'bd', name: '86 Diamonds' }, true],
    [{ region: 'Global', name: '86 Diamonds' }, true],
    [{ region: 'Indonesia', name: '86 Diamonds' }, false],
    [{ region: 'MY', name: '86 Diamonds' }, false],
    [{ region: null, supplier_product_key: 'mlbb/indonesia/86-diamonds', name: '86 Diamonds' }, false],
    [{ region: null, supplier_product_key: 'mlbb/global/86-diamonds', name: '86 Diamonds' }, true],
    [{ region: null, supplier_product_key: 'pubg/ph/60-uc', name: '60 UC' }, false],
    [{ region: null, supplier_product_key: 'ff/diamonds-100', name: '100 Diamonds (Malaysia)' }, false],
    [{ region: null, supplier_product_key: 'ff/diamonds-100', name: '100 Diamonds' }, true],
    // Ordinary words are not mistaken for country codes in names.
    [{ region: null, name: 'Weekly pass in my account for us' }, true],
    [{ region: 'Global', name: '86 Diamonds Indonesia promo' }, true],
  ])('%o -> %s', (pkg, expected) => {
    expect(isSellablePackage(pkg)).toBe(expected);
  });

  it('drops groups for other countries but keeps unlabelled ones', () => {
    const groups = [
      { slug: 'bd', products: [] },
      { slug: 'global', products: [] },
      { slug: 'indonesia', products: [] },
      { name: 'Philippines', products: [] },
      { products: [] },
    ];
    expect(pickBangladeshGroups(groups as any).map((g: any) => g.slug ?? g.name ?? '-')).toEqual([
      'bd',
      'global',
      '-',
    ]);
    expect(regionVerdict(['Bangladesh / India'])).toBe('bd');
  });
});

describe('PackagesService.listByGame', () => {
  const db = () => ({
    games: [
      { id: 'g1', name: 'MLBB', slug: 'mlbb', is_active: true, is_published: true, display_order: 1 },
      { id: 'g2', name: 'PUBG', slug: 'pubg', is_active: false, display_order: 2 },
    ],
    packages: [
      { id: 'p1', game_id: 'g1', name: '86 Diamonds', region: 'Bangladesh', is_active: true, display_order: 1, created_at: '1' },
      { id: 'p2', game_id: 'g1', name: '86 Diamonds', region: 'Indonesia', is_active: true, display_order: 2, created_at: '2' },
      { id: 'p3', game_id: 'g1', name: '172 Diamonds', region: 'Global', is_active: false, display_order: 3, created_at: '3' },
      { id: 'p4', game_id: 'g2', name: '60 UC', region: 'Global', is_active: true, display_order: 1, created_at: '4' },
    ],
  });

  it('shows active games with their active BD and global packages', async () => {
    const service = new PackagesService(createFakeSupabase(db()) as any);
    const result = await service.listByGame();
    expect(result.data.map((row) => [row.game.id, row.packages.map((p: any) => p.id)])).toEqual([
      ['g1', ['p1']],
    ]);
    expect(result.totals.hiddenForeign).toBe(1);
  });

  it('can include switched-off games and packages, never foreign ones', async () => {
    const service = new PackagesService(createFakeSupabase(db()) as any);
    const result = await service.listByGame({ includeInactive: true });
    expect(result.data.map((row) => [row.game.id, row.packages.map((p: any) => p.id)])).toEqual([
      ['g1', ['p1', 'p3']],
      ['g2', ['p4']],
    ]);
  });
});

describe('package counts shared by the admin pages', () => {
  it('counts only sellable packages, and live ones apart', async () => {
    const { countPackages } = await import('../packages/package-stats.js');
    const counts = countPackages(
      [
        { game_id: 'g1', region: 'Bangladesh', is_active: true, is_published: true, supplier_available: true, selling_price: 120 },
        { game_id: 'g1', region: 'Global', is_active: true, supplier_available: false, selling_price: 120 },
        { game_id: 'g1', region: 'Global', is_active: false, selling_price: 0 },
        { game_id: 'g1', region: 'Indonesia', is_active: true, selling_price: 90 },
        { game_id: 'g2', region: 'Indonesia', is_active: true, is_published: true, selling_price: 90 },
      ],
      new Map([['g2', { extra: ['indonesia'], disabled: [] }]]),
    );
    expect(counts.get('g1')).toEqual({ total: 3, active: 2, live: 1 });
    expect(counts.get('g2')).toEqual({ total: 1, active: 1, live: 1 });
  });
});
