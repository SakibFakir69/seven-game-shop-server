import type { SupabaseClient } from '@supabase/supabase-js';

import { isSellablePackage, loadRegionRules, type RegionRules } from '../pricing/package-region.js';

/**
 * One rule for "how many packages does this game have", shared by the
 * admin Games, Packages and Pricing pages so their numbers always agree.
 *
 * - total: packages the shop may sell (Bangladesh, global, or a region the
 *   admin allowed for the game). Other countries' packages are not counted.
 * - active: of those, the ones switched on.
 * - live: of those, the ones a customer can buy right now (switched on,
 *   published, in stock at the supplier and priced above 0).
 */
export interface GamePackageCounts {
  total: number;
  active: number;
  live: number;
}

export const PACKAGE_COUNT_FIELDS =
  'game_id, name, region, supplier_product_key, package_identifier, is_active, is_published, supplier_available, selling_price';

export function isLivePackage(pkg: {
  is_active?: unknown;
  is_published?: unknown;
  supplier_available?: unknown;
  selling_price?: unknown;
}): boolean {
  const price = Number(pkg.selling_price);
  return (
    pkg.is_active === true &&
    pkg.is_published !== false &&
    pkg.supplier_available !== false &&
    Number.isFinite(price) &&
    price > 0
  );
}

export function emptyCounts(): GamePackageCounts {
  return { total: 0, active: 0, live: 0 };
}

/** Counts packages per game from rows already loaded. */
export function countPackages(
  packages: any[],
  extraByGame: Map<string, RegionRules>,
): Map<string, GamePackageCounts> {
  const counts = new Map<string, GamePackageCounts>();
  for (const pkg of packages) {
    if (!isSellablePackage(pkg, extraByGame.get(pkg.game_id) ?? [])) continue;
    const entry = counts.get(pkg.game_id) ?? emptyCounts();
    entry.total += 1;
    if (pkg.is_active === true) entry.active += 1;
    if (isLivePackage(pkg)) entry.live += 1;
    counts.set(pkg.game_id, entry);
  }
  return counts;
}

/** Loads and counts the packages of the given games. */
export async function loadPackageCounts(
  client: SupabaseClient,
  gameIds: string[],
): Promise<Map<string, GamePackageCounts>> {
  if (gameIds.length === 0) return new Map();
  const [{ data, error }, extraByGame] = await Promise.all([
    client.from('packages').select(PACKAGE_COUNT_FIELDS).in('game_id', gameIds),
    loadRegionRules(client, gameIds),
  ]);
  if (error) throw error;
  return countPackages((data ?? []) as any[], extraByGame);
}
