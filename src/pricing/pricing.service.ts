import {
  isDefaultRegion,
  regionRulesOf,
  toRegionRules,
  type RegionRules,
  isSellablePackage,
  normalizeRegion,
  packageRegion,
  regionVerdict,
} from './package-region.js';
import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';

import { SupabaseService } from '../supabase/supabase.service.js';
import {
  nearlyEqual,
  numericOrNull,
  round2,
  suggestedSellingPrice,
  supplierCostBdt,
  type PricingMode,
} from './pricing.math.js';
import { RechargeGamesClient } from './rechargegames.client.js';
import {
  RechargeGamesApiError,
  type RechargeGamesCatalog,
  type RechargeGamesCategory,
  type RechargeGamesGroup,
  type RechargeGamesProduct,
} from './rechargegames.client.js';
import type {
  PricingHistoryQueryDto,
  SyncSupplierDto,
  UpdatePackagePricingDto,
  UpdatePricingSettingsDto,
} from './dto/pricing.dto.js';

export interface PricingActor {
  id?: string | null;
  email?: string | null;
  name?: string | null;
  role?: string | null;
}

export interface SyncSummary {
  supplier: string;
  gamesProcessed: number;
  gamesCreated: number;
  gamesLinked: number;
  packagesCreated: number;
  packagesUpdated: number;
  packagesUnchanged: number;
  packagesDiscontinued: number;
  packagesOutOfStock: number;
  /** Manual packages switched off because the new cost exceeds their price. */
  packagesBelowCost: number;
  /** Switched-off games, which get no supplier packages until turned on. */
  skippedInactive?: number;
  errors: string[];
}

interface NormalizedProduct {
  key: string;
  id: string;
  name: string;
  price: number;
  region: string | null;
  outOfStock: boolean;
  delivery: string | null;
}

interface PricingHistoryInput {
  gameId?: string | null;
  packageId?: string | null;
  supplierId?: string | null;
  action: string;
  source?: 'admin' | 'supplier_sync' | 'system';
  actorId?: string | null;
  oldValues?: Record<string, unknown>;
  newValues?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

const SUPPLIER_SLUG = 'rechargegames';
const MAX_PRICE = 10_000_000;

/**
 * True when a cost increase makes a live MANUAL package sell at a loss.
 * Packages already priced below cost are left alone: that was a choice.
 */
function fallsBelowCost(
  pkg: any,
  oldCost: number,
  newCost: number | null,
): boolean {
  if (pkg.pricing_mode !== 'MANUAL' || pkg.is_active === false) return false;
  const selling = numericOrNull(pkg.selling_price) ?? 0;
  return newCost !== null && selling >= oldCost && selling < newCost;
}

/** Never falls back to another category: that would relink the wrong game. */
function findCategory(
  catalog: RechargeGamesCatalog,
  slug: string,
): RechargeGamesCategory | undefined {
  const wanted = slug.toLowerCase();
  return catalog.categories.find((c) => c.slug.toLowerCase() === wanted);
}


/** Subscriptions need the customer's account login, which the shop does not take yet. */
function assertNotSubscription(slug: string, category: RechargeGamesCategory): void {
  const inputs = Array.isArray(category.inputs) ? category.inputs : [];
  if (inputs.some((i: any) => i?.name === 'account_email' || i?.name === 'account_password')) {
    throw new BadRequestException(
      `"${slug}" is a subscription that needs the customer's account login. Subscriptions are not supported yet.`,
    );
  }
}

/** Supplier list order: top-ups, then gift cards, then anything else. */
function kindRank(kind: string | undefined): number {
  const k = (kind ?? 'topup').toLowerCase();
  if (k === 'topup') return 0;
  if (k === 'giftcard') return 1;
  return 2;
}

/** A group's region id, the way it appears in product keys. */
function groupRegion(group: RechargeGamesGroup | undefined): string {
  return normalizeRegion(
    [group?.slug, group?.region, group?.name].find(
      (v) => typeof v === 'string' && v.trim(),
    ),
  );
}

function groupLabels(group: RechargeGamesGroup | undefined): string {
  return [group?.slug, group?.region, group?.name]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean)
    .join(' ');
}

/**
 * The shop sells Bangladesh-server packages plus global top-ups. Groups for
 * other countries (Indonesia, Singapore, ...) are left out.
 */
export function pickBangladeshGroups(
  groups: RechargeGamesGroup[],
  rulesInput: RegionRules | string[] = [],
): RechargeGamesGroup[] {
  // Bangladesh, global and unlabelled groups stay unless an admin switched
  // them off for this game; another country's group is dropped unless an
  // admin switched it on. Each product is checked again on its own.
  const rules = toRegionRules(rulesInput);
  return groups.filter((g) => {
    const region = groupRegion(g);
    if (region && rules.disabled.includes(region)) return false;
    return rules.extra.includes(region) || regionVerdict([groupLabels(g)]) !== 'foreign';
  });
}

/** A storefront game is both switched on and published. */
export function isGameLive(game: any): boolean {
  return game?.is_active === true && game?.is_published === true;
}

function categoryImage(category: RechargeGamesCategory): string | null {
  for (const key of ['image', 'image_url', 'icon', 'logo', 'thumbnail', 'cover']) {
    const value = (category as Record<string, unknown>)[key];
    if (typeof value === 'string' && /^https:\/\//i.test(value.trim())) {
      return value.trim().slice(0, 2048);
    }
  }
  return null;
}

@Injectable()
export class PricingService {
  private readonly logger = new Logger(PricingService.name);
  /** USDT rate for the sync that is running. */
  private syncRate: number | null = null;

  constructor(
    private readonly supabase: SupabaseService,
    private readonly recharge: RechargeGamesClient,
  ) {}

  private fail(action: string, error: unknown): never {
    const message =
      typeof error === 'object' && error && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    this.logger.error(`${action} failed: ${message}`);
    throw new InternalServerErrorException(
      'Unable to process pricing request right now',
    );
  }

  private actorId(actor?: PricingActor | null): string | null {
    return actor?.id ?? null;
  }

  /** Writes many history rows in a few calls instead of one per row. */
  private async logHistoryMany(inputs: PricingHistoryInput[]): Promise<void> {
    for (let i = 0; i < inputs.length; i += 500) {
      const { error } = await this.supabase.client.from('pricing_history').insert(
        inputs.slice(i, i + 500).map((input) => ({
          game_id: input.gameId ?? null,
          package_id: input.packageId ?? null,
          supplier_id: input.supplierId ?? null,
          action: input.action,
          source: input.source ?? 'admin',
          actor_id: input.actorId ?? null,
          old_values: input.oldValues ?? {},
          new_values: input.newValues ?? {},
          metadata: input.metadata ?? {},
        })),
      );
      if (error) this.logger.warn(`Pricing history log failed: ${error.message}`);
    }
  }

  private async logHistory(input: PricingHistoryInput): Promise<void> {
    const { error } = await this.supabase.client
      .from('pricing_history')
      .insert({
        game_id: input.gameId ?? null,
        package_id: input.packageId ?? null,
        supplier_id: input.supplierId ?? null,
        action: input.action,
        source: input.source ?? 'admin',
        actor_id: input.actorId ?? null,
        old_values: input.oldValues ?? {},
        new_values: input.newValues ?? {},
        metadata: input.metadata ?? {},
      });
    if (error) {
      this.logger.warn(`Pricing history log failed: ${error.message}`);
    }
  }

  private async getSupplierBySlug(slug = SUPPLIER_SLUG): Promise<any> {
    const { data, error } = await this.supabase.client
      .from('suppliers')
      .select('*')
      .eq('slug', slug)
      .maybeSingle();
    if (error) this.fail('Fetch supplier', error);
    if (!data) {
      throw new InternalServerErrorException(
        'Supplier is not configured in the database. Apply the pricing migration first.',
      );
    }
    return data;
  }

  private supplierInfo(supplier: any) {
    if (!supplier) return null;
    return {
      id: supplier.id,
      name: supplier.name,
      slug: supplier.slug,
      api_base_url: supplier.api_base_url,
      is_active: supplier.is_active,
      usdt_rate: numericOrNull(supplier.usdt_rate),
      usdt_rate_updated_at: supplier.usdt_rate_updated_at ?? null,
      configured: this.recharge.isConfigured(),
      webhook_configured: Boolean(
        (process.env.RECHARGEGAME_WEBHOOK_SECRET ?? '').trim(),
      ),
    };
  }

  private async fetchGameRow(gameId: string): Promise<any> {
    const { data, error } = await this.supabase.client
      .from('games')
      .select('*')
      .eq('id', gameId)
      .maybeSingle();
    if (error) this.fail('Fetch game', error);
    if (!data) throw new NotFoundException('Game not found');
    return this.withRate(data, await this.usdtRate());
  }

  /** The one USDT -> BDT rate, stored on the RechargeGames supplier row. */
  async usdtRate(): Promise<number | null> {
    const { data, error } = await this.supabase.client
      .from('suppliers')
      .select('usdt_rate')
      .eq('slug', SUPPLIER_SLUG)
      .maybeSingle();
    if (error) {
      this.logger.warn(`Load USDT rate failed: ${error.message}`);
      return null;
    }
    const rate = numericOrNull(data?.usdt_rate);
    return rate !== null && rate > 0 ? rate : null;
  }

  /**
   * Pricing code reads `game.exchange_rate`; the per-game column is no longer
   * used, so the global rate is put in its place.
   */
  private withRate(game: any, rate: number | null): any {
    return game ? { ...game, exchange_rate: rate } : game;
  }

  private assertGameLive(game: any): void {
    if (!isGameLive(game)) {
      throw new BadRequestException(
        'Activate this game before setting its prices.',
      );
    }
  }

  async getRate() {
    const supplier = await this.getSupplierBySlug();
    return {
      usdtRate: numericOrNull(supplier.usdt_rate),
      updatedAt: supplier.usdt_rate_updated_at ?? null,
    };
  }

  /** Saves the global rate and recalculates every AUTO package. */
  async setRate(usdtRate: number, actor?: PricingActor | null) {
    const rate = Number(usdtRate);
    if (!Number.isFinite(rate) || rate <= 0 || rate > 1000) {
      throw new BadRequestException(
        'USDT rate must be greater than 0 and at most 1000 BDT.',
      );
    }
    const supplier = await this.getSupplierBySlug();
    const now = new Date().toISOString();
    const { error } = await this.supabase.client
      .from('suppliers')
      .update({ usdt_rate: rate, usdt_rate_updated_at: now, updated_at: now })
      .eq('id', supplier.id);
    if (error) this.fail('Save USDT rate', error);

    const { data: games, error: gamesError } = await this.supabase.client
      .from('games')
      .select('*')
      .eq('supplier_id', supplier.id);
    if (gamesError) this.fail('Load games for rate change', gamesError);
    let recalculated = 0;
    for (const game of (games ?? []) as any[]) {
      recalculated += await this.recalculateAutoPackagesForGame(
        this.withRate(game, rate),
        actor,
      );
    }

    await this.logHistory({
      supplierId: supplier.id,
      action: 'usdt_rate_updated',
      source: 'admin',
      actorId: this.actorId(actor),
      oldValues: { usdtRate: numericOrNull(supplier.usdt_rate) },
      newValues: { usdtRate: rate },
      metadata: { autoPackagesRecalculated: recalculated },
    });
    return { usdtRate: rate, recalculated };
  }

  decoratePackage(pkg: any, game: any) {
    const supplierPrice = numericOrNull(pkg.supplier_price);
    // Game settings are authoritative; package columns are only a fallback
    // snapshot when a package is decorated without its game row.
    const rate = game
      ? numericOrNull(game.exchange_rate)
      : numericOrNull(pkg.exchange_rate);
    const margin = game
      ? numericOrNull(game.profit_margin)
      : numericOrNull(pkg.profit_margin);
    const cost =
      supplierPrice !== null && rate !== null
        ? supplierCostBdt(supplierPrice, rate)
        : null;
    // No margin pricing: prices are entered by hand.
    const suggested: number | null = null;
    void margin;
    const selling = numericOrNull(pkg.selling_price) ?? 0;
    return {
      ...pkg,
      supplier_price: supplierPrice,
      exchange_rate: numericOrNull(pkg.exchange_rate),
      profit_margin: numericOrNull(pkg.profit_margin),
      selling_price: selling,
      supplier_cost_bdt: cost,
      suggested_selling_price: suggested,
      expected_profit_bdt:
        cost !== null && selling > 0 ? round2(selling - cost) : null,
      effective_margin_pct:
        cost !== null && cost > 0 && selling > 0
          ? round2(((selling - cost) / cost) * 100)
          : null,
      can_auto_calculate: false,
    };
  }

  /* ------------------------------------------------------------------ games */

  async listGames() {
    const [gamesRes, packagesRes, suppliersRes] = await Promise.all([
      this.supabase.client
        .from('games')
        .select('*')
        .order('display_order', { ascending: true })
        .order('name', { ascending: true }),
      this.supabase.client
        .from('packages')
        .select(
          'id, game_id, name, region, package_identifier, is_active, is_published, selling_price, pricing_mode, supplier_available, supplier_id, supplier_product_key, supplier_synced_at, display_order',
        ),
      this.supabase.client.from('suppliers').select('*'),
    ]);
    if (gamesRes.error) this.fail('List pricing games', gamesRes.error);
    if (packagesRes.error) this.fail('List pricing packages', packagesRes.error);
    if (suppliersRes.error) this.fail('List suppliers', suppliersRes.error);

    const supplierMap = new Map<string, any>(
      (suppliersRes.data ?? []).map((s: any) => [s.id, s]),
    );
    const stats = new Map<string, Record<string, number>>();
    // Count only the packages the shop may sell (BD, global, or an allowed
    // region), the same rule as the Games and Packages pages.
    const extraByGame = new Map<string, RegionRules>(
      ((gamesRes.data ?? []) as any[]).map((g) => [g.id, regionRulesOf(g)]),
    );
    for (const pkg of (packagesRes.data ?? []) as any[]) {
      if (!isSellablePackage(pkg, extraByGame.get(pkg.game_id) ?? [])) continue;
      const current = stats.get(pkg.game_id) ?? {
        total: 0,
        live: 0,
        active: 0,
        unavailable: 0,
        unconfigured: 0,
        auto: 0,
        manual: 0,
        supplier_linked: 0,
      };
      current.total += 1;
      const selling = numericOrNull(pkg.selling_price) ?? 0;
      const available = pkg.supplier_available !== false;
      const live =
        pkg.is_active === true &&
        pkg.is_published !== false &&
        available &&
        selling > 0;
      if (live) current.live += 1;
      if (pkg.is_active === true) current.active += 1;
      if (!available) current.unavailable += 1;
      if (selling <= 0) current.unconfigured += 1;
      if ((pkg.pricing_mode ?? 'AUTO') === 'AUTO') current.auto += 1;
      else current.manual += 1;
      if (pkg.supplier_product_key) current.supplier_linked += 1;
      stats.set(pkg.game_id, current);
    }

    const defaultStats = () => ({
      total: 0,
      live: 0,
      active: 0,
      unavailable: 0,
      unconfigured: 0,
      auto: 0,
      manual: 0,
      supplier_linked: 0,
    });

    const supplier = supplierMap.get(
      (suppliersRes.data ?? []).find((s: any) => s.slug === SUPPLIER_SLUG)?.id,
    );
    const data = ((gamesRes.data ?? []) as any[]).map((game) => {
      const gameStats = stats.get(game.id) ?? defaultStats();
      // Packages are only live on the storefront when the game itself is
      // enabled and published.
      const storefrontOpen =
        game.is_active === true && game.is_published === true;
      const { exchange_rate: _unusedRate, ...rest } = game;
      return {
        ...rest,
        profit_margin: numericOrNull(game.profit_margin),
        supplier: game.supplier_id
          ? this.supplierInfo(supplierMap.get(game.supplier_id))
          : null,
        stats: storefrontOpen ? gameStats : { ...gameStats, live: 0 },
      };
    });

    return {
      data,
      supplier: this.supplierInfo(supplier),
    };
  }

  async getGamePricing(gameId: string) {
    const game = await this.fetchGameRow(gameId);
    const { data: packages, error } = await this.supabase.client
      .from('packages')
      .select('*')
      .eq('game_id', gameId)
      .order('display_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) this.fail('Load game packages', error);

    const supplier = game.supplier_id
      ? await this.supabase.client
          .from('suppliers')
          .select('*')
          .eq('id', game.supplier_id)
          .maybeSingle()
          .then((res: any) => res.data ?? null)
      : null;
    const rechargeSupplier = await this.getSupplierBySlug().catch(() => null);

    const { exchange_rate: _unusedRate, ...gameRow } = game;
    return {
      game: {
        ...gameRow,
        profit_margin: numericOrNull(game.profit_margin),
        supplier: this.supplierInfo(supplier),
      },
      // Bangladesh and global packages only.
      packages: ((packages ?? []) as any[])
        .filter((pkg) => isSellablePackage(pkg, regionRulesOf(game)))
        .map((pkg) => this.decoratePackage(pkg, game)),
      supplier: this.supplierInfo(rechargeSupplier),
    };
  }

  async updateGameSettings(
    gameId: string,
    dto: UpdatePricingSettingsDto,
    actor?: PricingActor | null,
  ) {
    const game = await this.fetchGameRow(gameId);
    const now = new Date().toISOString();
    const updates: Record<string, unknown> = {};
    const oldValues: Record<string, unknown> = {};
    const newValues: Record<string, unknown> = {};

    const track = (field: string, value: unknown) => {
      updates[field] = value;
      oldValues[field] = game[field] ?? null;
      newValues[field] = value;
    };

    if (dto.supplierId !== undefined) {
      if (dto.supplierId === null) {
        track('supplier_id', null);
      } else {
        const { data: supplier, error } = await this.supabase.client
          .from('suppliers')
          .select('id')
          .eq('id', dto.supplierId)
          .maybeSingle();
        if (error) this.fail('Validate supplier', error);
        if (!supplier) throw new BadRequestException('Supplier not found');
        track('supplier_id', dto.supplierId);
      }
    }

    if (dto.supplierGameSlug !== undefined) {
      const slug = dto.supplierGameSlug
        ? dto.supplierGameSlug.trim().toLowerCase()
        : null;
      track('supplier_game_slug', slug || null);
    }

    const changesPricing =
      dto.profitMargin !== undefined ||
      (dto.pricingMode !== undefined && dto.pricingMode !== null);
    if (changesPricing) this.assertGameLive(game);
    // Without a USDT rate the margin is still saved; prices are worked out
    // for every game as soon as the rate is set.

    if (dto.profitMargin !== undefined) {
      if (dto.profitMargin === null) {
        track('profit_margin', null);
      } else {
        const margin = Number(dto.profitMargin);
        if (!Number.isFinite(margin) || margin < 0 || margin > 1000) {
          throw new BadRequestException(
            'Profit margin must be between 0 and 1000 percent.',
          );
        }
        track('profit_margin', margin);
      }
    }

    if (dto.pricingMode !== undefined && dto.pricingMode !== null) {
      track('pricing_mode', dto.pricingMode);
    }
    // Active and published always move together: a game is either on sale
    // or it is not.
    const visible = dto.isActive ?? dto.isPublished;
    if (visible !== undefined) {
      track('is_active', visible);
      track('is_published', visible);
    }

    if (Object.keys(updates).length === 0) {
      throw new BadRequestException('No fields provided to update');
    }
    updates.updated_at = now;

    const { data: updatedGame, error } = await this.supabase.client
      .from('games')
      .update(updates)
      .eq('id', gameId)
      .select('*')
      .maybeSingle();
    if (error) this.fail('Update game pricing settings', error);
    if (!updatedGame) throw new NotFoundException('Game not found');

    const pricingInputsChanged =
      updates.profit_margin !== undefined ||
      updates.pricing_mode !== undefined;

    let recalculated = 0;
    if (pricingInputsChanged) {
      recalculated = await this.recalculateAutoPackagesForGame(
        this.withRate(updatedGame, game.exchange_rate ?? null),
        actor,
      );
    }

    const publishedChanged =
      updates.is_published !== undefined &&
      Boolean(game.is_published) !== Boolean(updatedGame.is_published);
    const activeChanged =
      updates.is_active !== undefined &&
      Boolean(game.is_active) !== Boolean(updatedGame.is_active);
    let action = 'game_settings_updated';
    if (publishedChanged) {
      action = updatedGame.is_published ? 'game_published' : 'game_unpublished';
    } else if (activeChanged) {
      action = updatedGame.is_active ? 'game_activated' : 'game_deactivated';
    } else if (pricingInputsChanged) {
      action = 'game_pricing_settings_updated';
    }

    await this.logHistory({
      gameId,
      supplierId: updatedGame.supplier_id ?? null,
      action,
      source: 'admin',
      actorId: this.actorId(actor),
      oldValues,
      newValues,
      metadata: {
        gameName: updatedGame.name,
        gameSlug: updatedGame.slug,
        autoPackagesRecalculated: recalculated,
      },
    });

    return this.getGamePricing(gameId);
  }

  /**
   * Recalculates only AUTO packages. MANUAL selling prices are never touched;
   * manual packages only get their BDT supplier-cost snapshot refreshed.
   */
  private async recalculateAutoPackagesForGame(
    game: any,
    actor?: PricingActor | null,
  ): Promise<number> {
    const { data: packages, error } = await this.supabase.client
      .from('packages')
      .select('*')
      .eq('game_id', game.id);
    if (error) this.fail('Load packages for recalculation', error);

    const rate = numericOrNull(game.exchange_rate);
    const margin = numericOrNull(game.profit_margin);
    const now = new Date().toISOString();
    let recalculated = 0;
    // Collected and written in a few bulk calls: one call per package made
    // saving a margin take tens of seconds on games with hundreds of packs.
    const rows: any[] = [];
    const history: PricingHistoryInput[] = [];
    const belowCostPackages: Array<{ pkg: any; oldPrice: number; cost: number | null }> = [];

    // The margin applies only to regions switched on for this game; packages
    // of switched-off regions are hidden and keep their old values.
    const rules = regionRulesOf(game);
    for (const pkg of (packages ?? []) as any[]) {
      if (!isSellablePackage(pkg, rules)) continue;
      const supplierPrice = numericOrNull(pkg.supplier_price);
      if (supplierPrice === null) continue;
      const mode: PricingMode = (pkg.pricing_mode ?? 'AUTO') === 'MANUAL' ? 'MANUAL' : 'AUTO';
      const oldSelling = numericOrNull(pkg.selling_price) ?? 0;
      const oldPrice = numericOrNull(pkg.price) ?? 0;
      const update: Record<string, unknown> = {
        exchange_rate: rate,
        profit_margin: margin,
        updated_at: now,
      };
      const cost = rate !== null ? supplierCostBdt(supplierPrice, rate) : null;
      if (cost !== null) update.price = cost;

      // Selling prices are entered by hand; only the cost follows the rate.
      const newSelling = oldSelling;
      void mode;
      void margin;

      const belowCost = fallsBelowCost(pkg, oldPrice, cost);
      if (belowCost) {
        update.is_active = false;
        update.is_published = false;
      }

      const changed =
        !nearlyEqual(oldSelling, newSelling) ||
        (cost !== null && !nearlyEqual(oldPrice, cost)) ||
        !nearlyEqual(numericOrNull(pkg.exchange_rate), rate) ||
        !nearlyEqual(numericOrNull(pkg.profit_margin), margin);
      if (!changed) continue;

      rows.push({ ...pkg, ...update });
      if (belowCost) belowCostPackages.push({ pkg, oldPrice, cost });
      if (!nearlyEqual(oldSelling, newSelling)) {
        history.push({
          gameId: game.id,
          packageId: pkg.id,
          supplierId: pkg.supplier_id ?? null,
          action: 'auto_price_recalculated',
          source: 'admin',
          actorId: this.actorId(actor),
          oldValues: { sellingPrice: oldSelling, price: oldPrice },
          newValues: { sellingPrice: newSelling, price: cost ?? oldPrice },
          metadata: {
            packageName: pkg.name,
            supplierProductKey: pkg.supplier_product_key ?? null,
            exchangeRate: rate,
            profitMargin: margin,
            supplierPrice,
            reason: 'game_pricing_settings_updated',
          },
        });
      }
    }

    for (let i = 0; i < rows.length; i += 200) {
      const { error: upsertError } = await this.supabase.client
        .from('packages')
        .upsert(rows.slice(i, i + 200), { onConflict: 'id' });
      if (upsertError) this.fail('Recalculate package pricing', upsertError);
    }
    for (const item of belowCostPackages) {
      await this.logBelowCost(item.pkg, item.oldPrice, item.cost, 'admin', actor);
    }
    await this.logHistoryMany(history);
    return recalculated;
  }


  private async logBelowCost(
    pkg: any,
    oldCost: number,
    newCost: number | null,
    source: 'admin' | 'supplier_sync',
    actor?: PricingActor | null,
  ): Promise<void> {
    await this.logHistory({
      gameId: pkg.game_id,
      packageId: pkg.id,
      supplierId: pkg.supplier_id ?? null,
      action: 'package_deactivated_below_cost',
      source,
      actorId: this.actorId(actor),
      oldValues: { price: oldCost, isActive: true },
      newValues: { price: newCost, isActive: false },
      metadata: {
        packageName: pkg.name,
        sellingPrice: numericOrNull(pkg.selling_price),
      },
    });
  }

  async updatePackagePricing(
    packageId: string,
    dto: UpdatePackagePricingDto,
    actor?: PricingActor | null,
  ) {
    const { data: pkg, error } = await this.supabase.client
      .from('packages')
      .select('*')
      .eq('id', packageId)
      .maybeSingle();
    if (error) this.fail('Fetch package', error);
    if (!pkg) throw new NotFoundException('Package not found');

    const game = await this.fetchGameRow(pkg.game_id);
    // Switching a package off is always allowed; anything else needs a live game.
    if (dto.isActive !== false) this.assertGameLive(game);
    const updates: Record<string, unknown> = {};
    const hasSellingPrice =
      dto.sellingPrice !== undefined && dto.sellingPrice !== null;
    if (
      (dto.pricingMode === undefined || dto.pricingMode === null) &&
      !hasSellingPrice &&
      dto.isActive === undefined &&
      dto.isPublished === undefined
    ) {
      throw new BadRequestException('No fields provided to update');
    }

    // Selling prices are entered by hand; there is no margin pricing.
    if (dto.pricingMode === 'AUTO') {
      throw new BadRequestException('Margin pricing is turned off. Enter the selling price by hand.');
    }
    const targetMode = 'MANUAL' as PricingMode;

    const rate = numericOrNull(game.exchange_rate);
    const margin = numericOrNull(game.profit_margin);
    const supplierPrice = numericOrNull(pkg.supplier_price);
    let resultingSelling = numericOrNull(pkg.selling_price) ?? 0;

    updates.pricing_mode = targetMode;
    if (supplierPrice !== null) {
      updates.exchange_rate = rate;
      updates.profit_margin = margin;
      if (rate !== null) {
        updates.price = supplierCostBdt(supplierPrice, rate);
      }
    }

    // Switching a package off must work even when its price cannot be
    // calculated, otherwise a misconfigured package can never be hidden.
    const switchingOff =
      dto.isActive === false ||
      (dto.isActive === undefined && dto.isPublished === false);
    const keepsMode = targetMode === (pkg.pricing_mode ?? 'AUTO');
    const cannotCalculate =
      supplierPrice === null || rate === null || margin === null;

    if (targetMode === 'AUTO' && switchingOff && keepsMode && cannotCalculate) {
      // Leave the stored price as it is.
    } else if (targetMode === 'AUTO') {
      if (supplierPrice === null) {
        throw new BadRequestException(
          'Auto Calculate requires a supplier product with a supplier price. Use Manual Override instead.',
        );
      }
      if (rate === null) {
        throw new BadRequestException(
          'Set the USDT rate in Settings before using Auto Calculate.',
        );
      }
      if (margin === null) {
        throw new BadRequestException(
          'Set the game profit margin before using Auto Calculate.',
        );
      }
      if (supplierPrice < 0) {
        throw new BadRequestException('Supplier price is invalid.');
      }
      const cost = supplierCostBdt(supplierPrice, rate);
      const selling = suggestedSellingPrice(supplierPrice, rate, margin);
      if (!Number.isFinite(selling) || selling < 0 || selling > MAX_PRICE) {
        throw new BadRequestException('Calculated selling price is out of range.');
      }
      updates.price = cost;
      updates.selling_price = selling;
      resultingSelling = selling;
    } else {
      if (hasSellingPrice) {
        const selling = Number(dto.sellingPrice);
        if (!Number.isFinite(selling) || selling < 0 || selling > MAX_PRICE) {
          throw new BadRequestException(
            `Selling price must be between 0 and ${MAX_PRICE.toLocaleString()} BDT.`,
          );
        }
        updates.selling_price = round2(selling);
        resultingSelling = round2(selling);
      }
    }

    if (dto.isActive !== undefined) {
      if (dto.isActive) {
        if (pkg.supplier_available === false) {
          throw new BadRequestException(
            'Cannot activate this package because the supplier product is currently unavailable.',
          );
        }
        if (resultingSelling <= 0) {
          throw new BadRequestException(
            'Set a selling price greater than 0 before activating this package.',
          );
        }
        updates.is_active = true;
        updates.is_published = true;
      } else {
        updates.is_active = false;
        updates.is_published = false;
      }
    } else if (dto.isPublished !== undefined) {
      if (dto.isPublished && resultingSelling <= 0) {
        throw new BadRequestException(
          'Set a selling price greater than 0 before publishing this package.',
        );
      }
      updates.is_published = dto.isPublished;
    }

    const now = new Date().toISOString();
    updates.updated_at = now;

    const { data: updated, error: updateError } = await this.supabase.client
      .from('packages')
      .update(updates)
      .eq('id', packageId)
      .select('*')
      .maybeSingle();
    if (updateError) {
      if ((updateError as any).code === '23505') {
        throw new BadRequestException(
          'Duplicate supplier product or package identifier.',
        );
      }
      this.fail('Update package pricing', updateError);
    }
    if (!updated) throw new NotFoundException('Package not found');

    const oldSelling = numericOrNull(pkg.selling_price) ?? 0;
    const newSelling = numericOrNull(updated.selling_price) ?? 0;
    const modeChanged = (pkg.pricing_mode ?? 'AUTO') !== updated.pricing_mode;
    const sellingChanged = !nearlyEqual(oldSelling, newSelling);
    const statusChanged =
      Boolean(pkg.is_active) !== Boolean(updated.is_active) ||
      Boolean(pkg.is_published) !== Boolean(updated.is_published);
    let action = 'package_updated';
    if (modeChanged) action = 'pricing_mode_changed';
    else if (sellingChanged) {
      action =
        updated.pricing_mode === 'AUTO'
          ? 'auto_price_recalculated'
          : 'selling_price_updated';
    } else if (statusChanged) {
      action = updated.is_active
        ? 'package_activated'
        : 'package_deactivated';
    }

    await this.logHistory({
      gameId: updated.game_id,
      packageId: updated.id,
      supplierId: updated.supplier_id ?? null,
      action,
      source: 'admin',
      actorId: this.actorId(actor),
      oldValues: {
        sellingPrice: oldSelling,
        price: numericOrNull(pkg.price) ?? 0,
        pricingMode: pkg.pricing_mode ?? 'AUTO',
        isActive: Boolean(pkg.is_active),
        isPublished: Boolean(pkg.is_published),
        exchangeRate: numericOrNull(pkg.exchange_rate),
        profitMargin: numericOrNull(pkg.profit_margin),
      },
      newValues: {
        sellingPrice: newSelling,
        price: numericOrNull(updated.price) ?? 0,
        pricingMode: updated.pricing_mode,
        isActive: Boolean(updated.is_active),
        isPublished: Boolean(updated.is_published),
        exchangeRate: numericOrNull(updated.exchange_rate),
        profitMargin: numericOrNull(updated.profit_margin),
      },
      metadata: {
        packageName: updated.name,
        supplierPrice: numericOrNull(updated.supplier_price),
        supplierProductKey: updated.supplier_product_key ?? null,
      },
    });

    return this.decoratePackage(updated, game);
  }

  /* --------------------------------------------------------- supplier sync */

  private normalizeProducts(
    category: RechargeGamesCategory,
    errors: string[],
    extraRegions: RegionRules | string[] = [],
  ): NormalizedProduct[] {
    const out: NormalizedProduct[] = [];
    const seenInCategory = new Set<string>();
    const groups: RechargeGamesGroup[] =
      Array.isArray(category.groups) && category.groups.length > 0
        ? pickBangladeshGroups(category.groups, extraRegions)
        : [{ slug: null as any, products: category.products ?? [] }];

    for (const group of groups) {
      const products = Array.isArray(group?.products) ? group.products : [];
      const region =
        [group?.slug, group?.region, group?.name]
          .map((v) => (typeof v === 'string' ? v.trim() : ''))
          .find(Boolean) ?? null;

      for (const product of products as RechargeGamesProduct[]) {
        if (!product || typeof product !== 'object') continue;
        const name = String(product.name ?? '').trim();
        const key = String(
          product.product_key ?? product.key ?? '',
        ).trim();
        if (!name || !key) {
          errors.push(
            `Skipped supplier product without name/product_key in ${category.slug}`,
          );
          continue;
        }
        if (seenInCategory.has(key)) continue;
        const price = Number(product.price);
        if (!Number.isFinite(price) || price < 0) {
          errors.push(`Skipped ${key}: invalid supplier price`);
          continue;
        }
        seenInCategory.add(key);
        if (!isSellablePackage({ region, name, supplier_product_key: key }, extraRegions)) {
          // Another country's package: never imported, and an existing copy
          // is discontinued below because its key is no longer seen.
          continue;
        }
        const productId = String(
          product.id ?? product.product_id ?? product.sku ?? key,
        ).trim();
        out.push({
          key,
          id: productId || key,
          name,
          price,
          region,
          outOfStock: Boolean(product.out_of_stock ?? product.outOfStock),
          delivery:
            typeof product.delivery === 'string' ? product.delivery : null,
        });
      }
    }
    return out;
  }

  private async syncCategory(
    game: any | null,
    category: RechargeGamesCategory,
    currency: string,
    supplier: any,
    actor: PricingActor | null | undefined,
    summary: SyncSummary,
  ): Promise<void> {
    const now = new Date().toISOString();
    let localGame = game;

    const products = this.normalizeProducts(
      category,
      summary.errors,
      // Switched-off regions are still synced so prices stay current; every
      // read path hides them.
      { extra: regionRulesOf(localGame).extra, disabled: [] },
    );
    const supplierListedProducts = [
      ...(category.products ?? []),
      ...(category.groups ?? []).flatMap((g) =>
        Array.isArray(g?.products) ? g.products : [],
      ),
    ].length;
    if (!localGame && products.length === 0) {
      // Nothing sold in Bangladesh: do not import the game at all.
      return;
    }
    if (localGame && products.length === 0 && supplierListedProducts === 0) {
      // More likely a supplier glitch than every package being withdrawn.
      summary.errors.push(
        `Supplier returned no products for ${localGame.slug}; packages were left unchanged.`,
      );
      return;
    }

    if (!localGame) {
      const slug = String(category.slug)
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
      if (!slug) {
        summary.errors.push(`Skipped category with invalid slug: ${category.slug}`);
        return;
      }
      const inputs = Array.isArray(category.inputs) ? category.inputs : [];
      const hasServerInput = inputs.some((i: any) => i?.name === 'server_id');
      const { data: created, error } = await this.supabase.client
        .from('games')
        .insert({
          name: (category.name || slug).slice(0, 100),
          slug,
          description: null,
          image_url: categoryImage(category),
          // Imported games stay off until an admin activates them.
          is_active: false,
          is_published: false,
          display_order: 0,
          requires_uid: true,
          requires_server_id: hasServerInput,
          supplier_id: supplier.id,
          supplier_game_slug: category.slug,
          supplier_game_id: null,
          pricing_mode: 'AUTO',
          updated_at: now,
        })
        .select('*')
        .single();
      if (error) {
        // A concurrent sync may have inserted the same slug; try once to fetch it.
        if ((error as any).code === '23505') {
          const { data: existing } = await this.supabase.client
            .from('games')
            .select('*')
            .eq('slug', slug)
            .maybeSingle();
          if (existing) {
            localGame = existing;
          } else {
            summary.errors.push(`Could not import game ${slug}: ${error.message}`);
            return;
          }
        } else {
          summary.errors.push(`Could not import game ${slug}: ${error.message}`);
          this.logger.warn(`Import game ${slug} failed: ${error.message}`);
          return;
        }
      } else {
        localGame = created;
        summary.gamesCreated += 1;
        await this.logHistory({
          gameId: created.id,
          supplierId: supplier.id,
          action: 'game_imported',
          source: 'supplier_sync',
          actorId: this.actorId(actor),
          newValues: {
            name: created.name,
            slug: created.slug,
            supplierGameSlug: category.slug,
            isPublished: false,
          },
          metadata: { supplier: supplier.slug, kind: category.kind ?? null },
        });
      }
    }

    if (!localGame) return;
    summary.gamesProcessed += 1;

    if (
      localGame.supplier_id !== supplier.id ||
      localGame.supplier_game_slug !== category.slug
    ) {
      const { error: linkError } = await this.supabase.client
        .from('games')
        .update({
          supplier_id: supplier.id,
          supplier_game_slug: category.slug,
          updated_at: now,
        })
        .eq('id', localGame.id);
      if (linkError) {
        summary.errors.push(`Could not link game ${localGame.slug}: ${linkError.message}`);
        return;
      }
      if (localGame.supplier_id !== supplier.id) summary.gamesLinked += 1;
      localGame = {
        ...localGame,
        supplier_id: supplier.id,
        supplier_game_slug: category.slug,
      };
    }

    if (!localGame.image_url) {
      const image = categoryImage(category);
      if (image) {
        await this.supabase.client
          .from('games')
          .update({ image_url: image })
          .eq('id', localGame.id)
          .is('image_url', null);
      }
    }

    const rate = this.syncRate;
    const margin = numericOrNull(localGame.profit_margin);
    // Selling prices are set only for regions switched on for this game.
    const liveRules = regionRulesOf(localGame);
    // New packages arrive without a selling price; an admin enters it.
    const defaultMode = 'MANUAL' as PricingMode;

    // Switched-off games get no supplier packages; they come in when the
    // game is turned on.
    if (!isGameLive(localGame)) {
      summary.skippedInactive = (summary.skippedInactive ?? 0) + 1;
      return;
    }

    const { data: existingPackages, error: packagesError } =
      await this.supabase.client
        .from('packages')
        .select('*')
        .eq('game_id', localGame.id);
    if (packagesError) {
      summary.errors.push(
        `Could not load packages for ${localGame.slug}: ${packagesError.message}`,
      );
      return;
    }

    const byKey = new Map<string, any>();
    const byIdentifier = new Map<string, any>();
    let maxDisplayOrder = 0;
    for (const pkg of (existingPackages ?? []) as any[]) {
      if (pkg.supplier_product_key) byKey.set(pkg.supplier_product_key, pkg);
      if (pkg.package_identifier) byIdentifier.set(pkg.package_identifier, pkg);
      maxDisplayOrder = Math.max(maxDisplayOrder, Number(pkg.display_order) || 0);
    }

    const seenKeys = new Set<string>();
    let nextDisplayOrder = maxDisplayOrder + 1;

    for (const product of products) {
      if (seenKeys.has(product.key)) continue;
      seenKeys.add(product.key);
      let existing = byKey.get(product.key) ?? byIdentifier.get(product.key);

      const cost =
        rate !== null ? supplierCostBdt(product.price, rate) : null;
      const supplierAvailable = !product.outOfStock;

      if (existing) {
        const oldSupplierPrice = numericOrNull(existing.supplier_price);
        const oldSelling = numericOrNull(existing.selling_price) ?? 0;
        const oldCost = numericOrNull(existing.price) ?? 0;
        const wasAvailable = existing.supplier_available !== false;
        // Selling prices are entered by hand: sync never changes them.
        const mode = 'MANUAL' as PricingMode;
        const wasLinked =
          existing.supplier_id === supplier.id && Boolean(existing.supplier_product_key);

        const update: Record<string, unknown> = {
          supplier_id: supplier.id,
          supplier_product_id: product.id,
          supplier_product_key: product.key,
          supplier_price: product.price,
          supplier_currency: currency,
          supplier_available: supplierAvailable,
          supplier_last_seen_at: now,
          supplier_synced_at: now,
          updated_at: now,
        };
        if (!existing.package_identifier) {
          update.package_identifier = product.key;
        }
        if (!existing.region && product.region) {
          update.region = product.region.slice(0, 100);
        }
        if (!existing.description && product.delivery) {
          update.description = `Delivery: ${product.delivery}`;
        }
        if (rate !== null) {
          update.exchange_rate = rate;
          update.price = cost;
        }
        if (margin !== null) update.profit_margin = margin;

        let newSelling = oldSelling;
        if (
          mode === 'AUTO' &&
          cost !== null &&
          margin !== null &&
          rate !== null &&
          isSellablePackage({ ...existing, region: existing.region ?? product.region }, liveRules)
        ) {
          newSelling = suggestedSellingPrice(product.price, rate, margin);
          update.selling_price = newSelling;
          update.profit_margin = margin;
          update.exchange_rate = rate;
        }

        const belowCost = fallsBelowCost(existing, oldCost, cost);
        if (belowCost) {
          update.is_active = false;
          update.is_published = false;
        }

        const supplierPriceChanged =
          oldSupplierPrice === null ||
          !nearlyEqual(oldSupplierPrice, product.price);
        const sellingChanged = !nearlyEqual(oldSelling, newSelling);
        const availabilityChanged = wasAvailable !== supplierAvailable;
        const changed =
          !wasLinked ||
          supplierPriceChanged ||
          existing.supplier_product_id !== product.id ||
          existing.supplier_product_key !== product.key ||
          sellingChanged ||
          availabilityChanged ||
          (cost !== null && !nearlyEqual(oldCost, cost));

        if (changed) {
          const { error: updateError } = await this.supabase.client
            .from('packages')
            .update(update)
            .eq('id', existing.id);
          if (updateError) {
            summary.errors.push(
              `Could not update ${localGame.slug}/${product.name}: ${updateError.message}`,
            );
            continue;
          }
          summary.packagesUpdated += 1;
          byKey.set(product.key, { ...existing, ...update });
          if (belowCost) {
            summary.packagesBelowCost += 1;
            await this.logBelowCost(
              existing,
              oldCost,
              cost,
              'supplier_sync',
              actor,
            );
          }
        } else {
          // Keep last_seen/synced fresh without touching price columns.
          await this.supabase.client
            .from('packages')
            .update({
              supplier_last_seen_at: now,
              supplier_synced_at: now,
            })
            .eq('id', existing.id);
          summary.packagesUnchanged += 1;
        }

        if (supplierPriceChanged || !wasLinked) {
          await this.logHistory({
            gameId: localGame.id,
            packageId: existing.id,
            supplierId: supplier.id,
            action: 'supplier_price_updated',
            source: 'supplier_sync',
            actorId: this.actorId(actor),
            oldValues: {
              supplierPrice: oldSupplierPrice,
              price: oldCost,
              sellingPrice: oldSelling,
              supplierAvailable: wasAvailable,
            },
            newValues: {
              supplierPrice: product.price,
              supplierCurrency: currency,
              price: cost ?? oldCost,
              sellingPrice: newSelling,
              supplierAvailable,
            },
            metadata: {
              packageName: existing.name,
              supplierProductKey: product.key,
              pricingMode: mode,
            },
          });
        }
        if (sellingChanged && mode === 'AUTO') {
          await this.logHistory({
            gameId: localGame.id,
            packageId: existing.id,
            supplierId: supplier.id,
            action: 'auto_price_recalculated',
            source: 'supplier_sync',
            actorId: this.actorId(actor),
            oldValues: { sellingPrice: oldSelling },
            newValues: { sellingPrice: newSelling },
            metadata: {
              packageName: existing.name,
              supplierProductKey: product.key,
              supplierPrice: product.price,
              exchangeRate: rate,
              profitMargin: margin,
              reason: 'supplier_catalog_sync',
            },
          });
        }
        if (availabilityChanged) {
          await this.logHistory({
            gameId: localGame.id,
            packageId: existing.id,
            supplierId: supplier.id,
            action: supplierAvailable
              ? 'package_available_again'
              : 'package_out_of_stock',
            source: 'supplier_sync',
            actorId: this.actorId(actor),
            oldValues: { supplierAvailable: wasAvailable },
            newValues: { supplierAvailable },
            metadata: {
              packageName: existing.name,
              supplierProductKey: product.key,
            },
          });
        }
      } else {
        // Newly discovered supplier package — never auto-publish or auto-activate.
        const mode: PricingMode = defaultMode;
        const selling =
          mode === 'AUTO' &&
          cost !== null &&
          margin !== null &&
          rate !== null &&
          isSellablePackage(
            { region: product.region, name: product.name, supplier_product_key: product.key },
            liveRules,
          )
            ? suggestedSellingPrice(product.price, rate, margin)
            : 0;
        const insert = {
          game_id: localGame.id,
          name: product.name.slice(0, 120),
          description: product.delivery ? `Delivery: ${product.delivery}` : null,
          price: cost ?? 0,
          selling_price: selling,
          currency: 'BDT',
          region: product.region ? product.region.slice(0, 100) : null,
          package_identifier: product.key,
          is_active: false,
          is_published: false,
          display_order: nextDisplayOrder++,
          supplier_id: supplier.id,
          supplier_product_id: product.id,
          supplier_product_key: product.key,
          supplier_price: product.price,
          supplier_currency: currency,
          exchange_rate: rate,
          profit_margin: margin,
          pricing_mode: mode,
          supplier_available: supplierAvailable,
          supplier_last_seen_at: now,
          supplier_synced_at: now,
          updated_at: now,
        };
        const { data: created, error: insertError } = await this.supabase.client
          .from('packages')
          .insert(insert)
          .select('*')
          .single();
        if (insertError || !created) {
          summary.errors.push(
            `Could not add ${localGame.slug}/${product.name}: ${insertError?.message ?? 'unknown error'}`,
          );
          continue;
        }
        summary.packagesCreated += 1;
        byKey.set(product.key, created);
        await this.logHistory({
          gameId: localGame.id,
          packageId: created.id,
          supplierId: supplier.id,
          action: 'package_discovered',
          source: 'supplier_sync',
          actorId: this.actorId(actor),
          newValues: {
            name: created.name,
            supplierPrice: product.price,
            supplierCurrency: currency,
            price: cost,
            sellingPrice: selling,
            pricingMode: mode,
            supplierAvailable,
            isActive: false,
            isPublished: false,
          },
          metadata: {
            supplierProductKey: product.key,
            region: product.region,
            outOfStock: product.outOfStock,
          },
        });
      }
    }

    // Products previously synced for this game but absent from the latest
    // catalog are discontinued. We only flag availability; manual prices and
    // activation flags are left intact.
    await this.discontinuePackages(
      ((existingPackages ?? []) as any[]).filter(
        (pkg) => !seenKeys.has(pkg.supplier_product_key),
      ),
      supplier,
      actor,
      summary,
    );

    summary.packagesOutOfStock += products.filter((p) => p.outOfStock).length;
    await this.supabase.client
      .from('games')
      .update({ supplier_synced_at: now })
      .eq('id', localGame.id);
  }

  /** Flag supplier-linked packages that are gone from the catalog. */
  private async discontinuePackages(
    packages: any[],
    supplier: any,
    actor: PricingActor | null | undefined,
    summary: SyncSummary,
  ): Promise<void> {
    const now = new Date().toISOString();
    for (const pkg of packages) {
      if (
        pkg.supplier_id !== supplier.id ||
        !pkg.supplier_product_key ||
        pkg.supplier_available === false
      ) {
        continue;
      }
      const { error } = await this.supabase.client
        .from('packages')
        .update({
          supplier_available: false,
          supplier_synced_at: now,
          updated_at: now,
        })
        .eq('id', pkg.id);
      if (error) {
        summary.errors.push(
          `Could not mark ${pkg.name} discontinued: ${error.message}`,
        );
        continue;
      }
      summary.packagesDiscontinued += 1;
      await this.logHistory({
        gameId: pkg.game_id,
        packageId: pkg.id,
        supplierId: supplier.id,
        action: 'package_discontinued',
        source: 'supplier_sync',
        actorId: this.actorId(actor),
        oldValues: { supplierAvailable: true },
        newValues: { supplierAvailable: false },
        metadata: {
          packageName: pkg.name,
          supplierProductKey: pkg.supplier_product_key,
        },
      });
    }
  }

  /**
   * The supplier's games (top-ups first), with the shop game each one is
   * linked to, for the admin's supplier game picker.
   */
  async supplierGames() {
    if (!this.recharge.isConfigured()) {
      throw new BadRequestException(
        'RechargeGames API key is not configured on the server. Add RECHARGEGAME_API_KEY to the server environment.',
      );
    }
    const [index, localRes] = await Promise.all([
      this.recharge.fetchIndex(),
      this.supabase.client.from('games').select('id, name, slug, supplier_game_slug'),
    ]);
    if (localRes.error) this.fail('List games', localRes.error);

    const linked = new Map<string, { id: string; name: string }>();
    for (const g of (localRes.data ?? []) as any[]) {
      const key = String(g.supplier_game_slug || '').toLowerCase();
      if (key) linked.set(key, { id: g.id, name: g.name });
    }

    const data = index.categories
      .map((c) => {
        const raw = (c as any).regions;
        const regions = Array.isArray(raw)
          ? raw
              .map((r: any) => (typeof r === 'string' ? r : (r?.name ?? r?.slug ?? '')))
              .filter((r: string) => typeof r === 'string' && r.trim())
          : [];
        return {
          slug: c.slug,
          name: c.name || c.slug,
          kind: c.kind ?? 'topup',
          products: c.productCount ?? null,
          regions,
          linkedTo: linked.get(c.slug.toLowerCase()) ?? null,
        };
      })
      .sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.name.localeCompare(b.name));
    return { data };
  }

  /**
   * Links a shop game to a supplier game (or unlinks it with null), then
   * imports that game's packages. One supplier game can feed only one shop
   * game, so orders never go to the wrong game.
   */
  /**
   * Adds a new shop game from a RechargeGames game: creates it switched off,
   * links it and imports its packages (switched off, with no price), so an
   * admin can add an image and prices before turning it on.
   */
  async importSupplierGame(slugInput: string, actor?: PricingActor | null) {
    if (!this.recharge.isConfigured()) {
      throw new BadRequestException('RechargeGames API key is not configured on the server.');
    }
    const slug = slugInput.trim().toLowerCase();
    const { data: existing, error: existingError } = await this.supabase.client
      .from('games')
      .select('id, name, slug, supplier_game_slug');
    if (existingError) this.fail('Check existing games', existingError);
    const clash = ((existing ?? []) as any[]).find(
      (g) =>
        String(g.supplier_game_slug || '').toLowerCase() === slug ||
        String(g.slug || '').toLowerCase() === slug,
    );
    if (clash) {
      throw new BadRequestException(
        String(clash.supplier_game_slug || '').toLowerCase() === slug
          ? `"${slug}" is already added as ${clash.name}.`
          : `A game with the slug "${slug}" already exists (${clash.name}). Link it from Pricing instead.`,
      );
    }

    const catalog = await this.recharge.fetchGame(slug, true);
    const category = findCategory(catalog, slug);
    if (!category) throw new BadRequestException(`RechargeGames has no game "${slug}".`);
    assertNotSubscription(slug, category);
    const name = String(category.name || slug).trim().slice(0, 100) || slug;

    const { data: created, error } = await this.supabase.client
      .from('games')
      .insert({
        name,
        slug,
        image_url: categoryImage(category),
        is_active: false,
        is_published: false,
      })
      .select('id')
      .single();
    if (error) {
      if ((error as any).code === '23505') {
        throw new BadRequestException(`A game with the slug "${slug}" already exists.`);
      }
      this.fail('Create game', error);
    }
    const gameId = (created as any).id as string;
    return this.linkSupplierGame(gameId, slug, actor);
  }

  /**
   * Brings in a game's supplier packages when it is turned on. Errors are
   * returned, not thrown, so turning the game on never fails because of
   * the supplier.
   */
  async syncOnActivate(gameId: string, actor?: PricingActor | null) {
    try {
      const game = await this.fetchGameRow(gameId);
      if (!game.supplier_game_slug || !this.recharge.isConfigured()) {
        return { sync: null, syncError: null };
      }
      return { sync: await this.syncSupplier({ gameId }, actor), syncError: null };
    } catch (err) {
      return { sync: null, syncError: err instanceof Error ? err.message : 'Sync failed.' };
    }
  }

  async linkSupplierGame(gameId: string, slugInput: string | null, actor?: PricingActor | null) {
    const game = await this.fetchGameRow(gameId);
    const slug = slugInput ? slugInput.trim().toLowerCase() : null;

    let supplierId: string | null = null;
    let requiresServerId: boolean | null = null;
    let requiresUid = true;
    if (slug) {
      if (!this.recharge.isConfigured()) {
        throw new BadRequestException('RechargeGames API key is not configured on the server.');
      }
      const { data: taken, error: takenError } = await this.supabase.client
        .from('games')
        .select('id, name')
        .eq('supplier_game_slug', slug)
        .neq('id', gameId)
        .maybeSingle();
      if (takenError) this.fail('Check supplier game link', takenError);
      if (taken) {
        throw new BadRequestException(
          `"${slug}" is already linked to ${taken.name}. Unlink it there first.`,
        );
      }
      const catalog = await this.recharge.fetchGame(slug, true);
      const category = findCategory(catalog, slug);
      if (!category) {
        throw new BadRequestException(`RechargeGames has no game "${slug}".`);
      }
      const inputs = Array.isArray(category.inputs) ? category.inputs : [];
      assertNotSubscription(slug, category);
      requiresServerId = inputs.some((i: any) => i?.name === 'server_id');
      // Gift cards and code-delivered packs ask for nothing: no player ID.
      requiresUid = inputs.length === 0 && category.kind === 'giftcard'
        ? false
        : inputs.length === 0
          ? true
          : inputs.some((i: any) => i?.name === 'player_id');
      supplierId = (await this.getSupplierBySlug()).id;
    }

    const updates: Record<string, unknown> = {
      supplier_id: supplierId,
      supplier_game_slug: slug,
      updated_at: new Date().toISOString(),
    };
    if (requiresServerId !== null) {
      updates.requires_uid = requiresUid;
      updates.requires_server_id = requiresServerId;
    }
    const { error } = await this.supabase.client.from('games').update(updates).eq('id', gameId);
    if (error) this.fail('Link supplier game', error);

    await this.logHistory({
      gameId,
      supplierId,
      action: slug ? 'supplier_game_linked' : 'supplier_game_unlinked',
      source: 'admin',
      actorId: this.actorId(actor),
      oldValues: { supplierGameSlug: game.supplier_game_slug ?? null },
      newValues: { supplierGameSlug: slug, requiresServerId, requiresUid },
      metadata: { gameName: game.name },
    });

    // Import the linked game's packages now.
    let sync: SyncSummary | null = null;
    let syncError: string | null = null;
    if (slug) {
      try {
        sync = await this.syncSupplier({ gameId }, actor);
      } catch (err) {
        syncError = err instanceof Error ? err.message : 'Sync failed.';
      }
    }
    return { game: (await this.getGamePricing(gameId)).game, sync, syncError };
  }

  /**
   * Every region of one game, from the supplier catalog and from the
   * packages already in the shop, with its on/off switch. Bangladesh,
   * global and unlabelled regions are on by default; other countries are
   * off by default. An admin can switch any of them.
   */
  async supplierRegions(gameId: string) {
    const game = await this.fetchGameRow(gameId);
    const rules = regionRulesOf(game);
    const { data: packages, error } = await this.supabase.client
      .from('packages')
      .select('name, region, supplier_product_key, package_identifier, is_active, is_published, supplier_available, selling_price')
      .eq('game_id', gameId);
    if (error) this.fail('Load game packages', error);

    type Row = {
      region: string;
      label: string;
      products: number;
      outOfStock: number;
      kind: 'bd' | 'global' | 'foreign' | 'unknown';
      defaultOn: boolean;
      enabled: boolean;
      localPackages: number;
      activePackages: number;
      livePackages: number;
      onSupplier: boolean;
    };
    const rows = new Map<string, Row>();
    const rowFor = (region: string, label: string, labels: unknown[]): Row => {
      const existing = rows.get(region);
      if (existing) return existing;
      const kind = region || labels.some(Boolean) ? regionVerdict(labels) : 'unknown';
      const defaultOn = kind !== 'foreign';
      const row: Row = {
        region,
        label: label || 'No region',
        products: 0,
        outOfStock: 0,
        kind,
        defaultOn,
        enabled: region
          ? defaultOn
            ? !rules.disabled.includes(region)
            : rules.extra.includes(region)
          : true,
        localPackages: 0,
        activePackages: 0,
        livePackages: 0,
        onSupplier: false,
      };
      rows.set(region, row);
      return row;
    };

    let supplierError: string | null = null;
    if (this.recharge.isConfigured()) {
      try {
        const slug = game.supplier_game_slug || game.slug;
        const catalog = await this.recharge.fetchGame(slug);
        const category = findCategory(catalog, slug);
        if (!category) {
          supplierError = `The supplier has no game "${slug}". Check the supplier game slug.`;
        } else {
          const groups: RechargeGamesGroup[] =
            Array.isArray(category.groups) && category.groups.length > 0
              ? category.groups
              : [{ products: category.products ?? [] }];
          for (const group of groups) {
            const label = [group?.name, group?.region, group?.slug].find(
              (v) => typeof v === 'string' && v.trim(),
            );
            const row = rowFor(groupRegion(group), String(label ?? ''), [groupLabels(group)]);
            const products = Array.isArray(group?.products) ? group.products : [];
            row.onSupplier = true;
            row.products += products.length;
            row.outOfStock += products.filter((p: any) => p?.out_of_stock || p?.outOfStock).length;
          }
        }
      } catch (err) {
        supplierError = err instanceof Error ? err.message : 'Could not load the supplier catalog.';
      }
    } else {
      supplierError = 'The RechargeGames API key is not configured, so only regions of packages already in the shop are listed.';
    }

    // Regions of packages already in the shop, including ones the supplier
    // no longer lists or that were added by hand.
    for (const pkg of (packages ?? []) as any[]) {
      const region = packageRegion(pkg);
      const label = typeof pkg.region === 'string' && pkg.region.trim() ? pkg.region.trim() : region;
      const row = rowFor(region, label, [pkg.region || region]);
      row.localPackages += 1;
      if (pkg.is_active === true) row.activePackages += 1;
      const price = Number(pkg.selling_price);
      if (
        pkg.is_active === true &&
        pkg.is_published !== false &&
        pkg.supplier_available !== false &&
        price > 0
      ) {
        row.livePackages += 1;
      }
    }

    const order = { bd: 0, global: 1, unknown: 2, foreign: 3 } as const;
    const regions = [...rows.values()].sort(
      (x, y) => order[x.kind] - order[y.kind] || x.label.localeCompare(y.label),
    );

    return {
      game: { id: game.id, name: game.name, slug: game.slug },
      rules,
      regions,
      supplierError,
    };
  }

  /** Switches one region of one game on or off, then re-syncs the game. */
  async setRegionEnabled(
    gameId: string,
    regionInput: string,
    enabled: boolean,
    actor?: PricingActor | null,
  ) {
    const game = await this.fetchGameRow(gameId);
    const region = normalizeRegion(regionInput);
    if (!region) throw new BadRequestException('Region is required.');
    const before = regionRulesOf(game);
    const extra = new Set(before.extra);
    const disabled = new Set(before.disabled);
    if (isDefaultRegion([region])) {
      extra.delete(region);
      if (enabled) disabled.delete(region);
      else disabled.add(region);
    } else {
      disabled.delete(region);
      if (enabled) extra.add(region);
      else extra.delete(region);
    }
    const after = { extra: [...extra].slice(0, 50), disabled: [...disabled].slice(0, 50) };

    const { error } = await this.supabase.client
      .from('games')
      .update({
        extra_regions: after.extra,
        disabled_regions: after.disabled,
        updated_at: new Date().toISOString(),
      })
      .eq('id', gameId);
    if (error) {
      if (/extra_regions|disabled_regions/.test(String(error.message))) {
        throw new BadRequestException(
          'Run the migrations 20261222020000_game_extra_regions.sql and 20261222030000_game_disabled_regions.sql in Supabase first.',
        );
      }
      this.fail('Save region switch', error);
    }

    await this.logHistory({
      gameId,
      action: enabled ? 'region_enabled' : 'region_disabled',
      source: 'admin',
      actorId: this.actorId(actor),
      oldValues: before as any,
      newValues: after as any,
      metadata: { gameName: game.name, region },
    });

    // Switching a region on imports its packages now and prices them with
    // the game's margin.
    let sync: SyncSummary | null = null;
    if (enabled) {
      if (this.recharge.isConfigured() && (game.supplier_id || game.supplier_game_slug)) {
        sync = await this.syncSupplier({ gameId }, actor).catch(() => null);
      }
      await this.recalculateAutoPackagesForGame(await this.fetchGameRow(gameId), actor);
    }
    return { ...(await this.supplierRegions(gameId)), sync };
  }

  async syncSupplier(dto: SyncSupplierDto, actor?: PricingActor | null) {
    if (!this.recharge.isConfigured()) {
      throw new BadRequestException(
        'RechargeGames API key is not configured on the server. Add RECHARGEGAME_API_KEY to the server environment before syncing.',
      );
    }
    const supplier = await this.getSupplierBySlug();
    this.syncRate = numericOrNull(supplier.usdt_rate);
    const summary: SyncSummary = {
      supplier: supplier.slug,
      gamesProcessed: 0,
      gamesCreated: 0,
      gamesLinked: 0,
      packagesCreated: 0,
      packagesUpdated: 0,
      packagesUnchanged: 0,
      packagesDiscontinued: 0,
      packagesOutOfStock: 0,
      packagesBelowCost: 0,
      errors: [],
    };

    try {
      if (dto.gameId) {
        const game = await this.fetchGameRow(dto.gameId);
        const supplierSlug = game.supplier_game_slug || game.slug;
        const catalog = await this.recharge.fetchGame(supplierSlug, true);
        const category = findCategory(catalog, supplierSlug);
        if (!category) {
          throw new BadRequestException(
            `Supplier catalog has no products for "${supplierSlug}".`,
          );
        }
        await this.syncCategory(
          game,
          category,
          catalog.currency,
          supplier,
          actor,
          summary,
        );
      } else if (dto.slug) {
        const slug = dto.slug.toLowerCase();
        let { data: localGame, error: localError } = await this.supabase.client
          .from('games')
          .select('*')
          .eq('slug', slug)
          .maybeSingle();
        if (localError) this.fail('Fetch game for sync', localError);
        if (!localGame) {
          const alt = await this.supabase.client
            .from('games')
            .select('*')
            .eq('supplier_game_slug', slug)
            .maybeSingle();
          if (alt.error) this.fail('Fetch supplier-linked game', alt.error);
          localGame = alt.data ?? null;
        }
        if (localGame) {
          const supplierSlug = localGame.supplier_game_slug || localGame.slug;
          const catalog = await this.recharge.fetchGame(supplierSlug, true);
          const category = findCategory(catalog, supplierSlug);
          if (!category) {
            throw new BadRequestException(
              `Supplier catalog has no products for "${supplierSlug}".`,
            );
          }
          await this.syncCategory(
            localGame,
            category,
            catalog.currency,
            supplier,
            actor,
            summary,
          );
        } else {
          const catalog = await this.recharge.fetchGame(slug, true);
          const category = findCategory(catalog, slug);
          if (!category) {
            throw new NotFoundException(
              `No local game or supplier catalog entry found for "${slug}".`,
            );
          }
          await this.syncCategory(
            null,
            category,
            catalog.currency,
            supplier,
            actor,
            summary,
          );
        }
      } else {
        const catalog = await this.recharge.fetchCatalog(true);
        if (catalog.categories.length === 0) {
          throw new BadRequestException(
            'Supplier returned an empty catalog; nothing was changed.',
          );
        }
        const { data: games, error: gamesError } = await this.supabase.client
          .from('games')
          .select('*');
        if (gamesError) this.fail('Load games for sync', gamesError);
        const gameList = (games ?? []) as any[];
        for (const category of catalog.categories) {
          const categorySlug = category.slug.toLowerCase();
          const linked = gameList.find(
            (g) =>
              g.supplier_id === supplier.id &&
              g.supplier_game_slug?.toLowerCase() === categorySlug,
          );
          const sameSlug = gameList.find((g) => g.slug === categorySlug);
          if (
            !linked &&
            sameSlug?.supplier_id === supplier.id &&
            sameSlug.supplier_game_slug
          ) {
            summary.errors.push(
              `Skipped ${category.slug}: the local game is linked to supplier game ${sameSlug.supplier_game_slug}.`,
            );
            continue;
          }
          const localGame = linked ?? sameSlug ?? null;
          await this.syncCategory(
            localGame,
            category,
            catalog.currency,
            supplier,
            actor,
            summary,
          );
        }

        // Games the supplier dropped completely never reach syncCategory.
        const catalogSlugs = new Set(
          catalog.categories.map((c) => c.slug.toLowerCase()),
        );
        for (const game of gameList) {
          if (
            game.supplier_id !== supplier.id ||
            !game.supplier_game_slug ||
            catalogSlugs.has(game.supplier_game_slug.toLowerCase())
          ) {
            continue;
          }
          const { data: packages, error } = await this.supabase.client
            .from('packages')
            .select('*')
            .eq('game_id', game.id);
          if (error) {
            summary.errors.push(
              `Could not load packages for ${game.slug}: ${error.message}`,
            );
            continue;
          }
          await this.discontinuePackages(
            packages ?? [],
            supplier,
            actor,
            summary,
          );
        }
      }
    } catch (error) {
      if (error instanceof RechargeGamesApiError) {
        throw new BadRequestException(
          `RechargeGames sync failed: ${error.message}`,
        );
      }
      throw error;
    }

    await this.logHistory({
      supplierId: supplier.id,
      action: 'supplier_sync_completed',
      source: 'supplier_sync',
      actorId: this.actorId(actor),
      newValues: summary as unknown as Record<string, unknown>,
      metadata: {
        gameId: dto.gameId ?? null,
        slug: dto.slug ?? null,
      },
    });

    return summary;
  }

  /** Safe connection check for the supplier. */
  async checkSupplierHealth() {
    const supplier = await this.getSupplierBySlug();
    const base = {
      supplier: {
        ...this.supplierInfo(supplier),
        api_base_url: supplier.api_base_url || this.recharge.apiBaseUrl(),
      },
      webhookUrlPath: '/webhooks/rechargegames',
    };
    if (!this.recharge.isConfigured()) {
      return {
        ...base,
        ok: false,
        configured: false,
        error:
          'RECHARGEGAME_API_KEY is not set on the server. Add it and redeploy the API.',
      };
    }
    const startedAt = Date.now();
    try {
      const [ping, balance] = await Promise.allSettled([
        this.recharge.ping(),
        this.recharge.getBalance(),
      ]);
      if (ping.status === 'rejected') {
        const reason =
          ping.reason instanceof Error ? ping.reason.message : String(ping.reason);
        return { ...base, ok: false, configured: true, error: reason };
      }
      const balanceUsdt =
        balance.status === 'fulfilled'
          ? (balance.value?.balance_usdt ?? null)
          : null;
      return {
        ...base,
        ok: true,
        configured: true,
        latencyMs: Date.now() - startedAt,
        balanceUsdt,
        balanceError:
          balance.status === 'rejected'
            ? balance.reason instanceof Error
              ? balance.reason.message
              : String(balance.reason)
            : null,
      };
    } catch (error) {
      return {
        ...base,
        ok: false,
        configured: true,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /* -------------------------------------------------------------- history */

  async listHistory(query: PricingHistoryQueryDto) {
    const limit = Math.min(
      Math.max(Math.trunc(Number(query.limit) || 30), 1),
      100,
    );
    const page = Math.max(Math.trunc(Number(query.page) || 1), 1);
    const from = (page - 1) * limit;
    const to = from + limit - 1;

    const build = (withJoins: boolean) => {
      let q = this.supabase.client
        .from('pricing_history')
        .select(
          withJoins
            ? '*, games(name, slug), packages(name), users(name, email)'
            : '*',
          { count: 'exact' },
        )
        .order('created_at', { ascending: false })
        .range(from, to);
      if (query.gameId) q = q.eq('game_id', query.gameId);
      if (query.packageId) q = q.eq('package_id', query.packageId);
      if (query.action) q = q.eq('action', query.action);
      if (query.source) q = q.eq('source', query.source);
      if (query.from) q = q.gte('created_at', query.from);
      if (query.to) q = q.lte('created_at', query.to);
      return q;
    };

    let result: any = await build(true);
    if (result.error) {
      // Fall back to plain rows if PostgREST cannot resolve a relationship.
      result = await build(false);
    }
    if (result.error) this.fail('List pricing history', result.error);

    const total = result.count ?? 0;
    return {
      data: result.data ?? [],
      pagination: {
        page,
        limit,
        total,
        totalPages: total ? Math.ceil(total / limit) : 0,
      },
    };
  }
}
