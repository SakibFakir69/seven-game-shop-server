import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';

import { isSellablePackage, loadRegionRules } from '../pricing/package-region.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import { CreatePackageDto } from './dto/create-package.dto.js';
import { UpdatePackageDto } from './dto/update-package.dto.js';
import { PackageOrderItemDto } from './dto/reorder-packages.dto.js';

export interface PackageListFilters {
  gameId?: string;
  isActive?: boolean;
  search?: string;
  page?: number;
  limit?: number;
}

/**
 * Columns safe to expose on public endpoints. `price` is the supplier cost and
 * must never leak to customers.
 */
export const PUBLIC_PACKAGE_FIELDS =
  'id, game_id, name, description, selling_price, currency, region, package_identifier, is_active, display_order, created_at, updated_at';

/**
 * Read for the region check, which looks at the supplier key the same way the
 * game list does; dropped again before packages reach the customer.
 */
export const SELLABLE_PACKAGE_FIELDS = `${PUBLIC_PACKAGE_FIELDS}, supplier_product_key`;

/** Keeps sellable packages and removes the internal supplier key. */
export function publicSellablePackages(rows: any[], isSellable: (pkg: any) => boolean): any[] {
  return rows.filter(isSellable).map(({ supplier_product_key: _key, ...pkg }) => pkg);
}

@Injectable()
export class PackagesService {
  private readonly logger = new Logger(PackagesService.name);

  constructor(private readonly supabase: SupabaseService) {}

  private fail(action: string, error: unknown): never {
    const message =
      typeof error === 'object' && error && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    this.logger.error(`${action} failed: ${message}`);
    throw new InternalServerErrorException(
      'Unable to process package right now',
    );
  }

  private handleWriteError(action: string, error: any): never {
    if (error?.code === '23505') {
      throw new BadRequestException(
        'Package identifier already exists for this game',
      );
    }
    if (error?.code === '23503') {
      throw new BadRequestException('Game not found');
    }
    this.fail(action, error);
  }

  private mapCreate(dto: CreatePackageDto) {
    return {
      game_id: dto.gameId,
      name: dto.name,
      description: dto.description || null,
      price: dto.price ?? 0,
      selling_price: dto.sellingPrice,
      currency: dto.currency ?? 'BDT',
      region: dto.region || null,
      package_identifier: dto.packageIdentifier || null,
      pricing_mode: 'MANUAL',
      ...(dto.isActive !== undefined ? { is_active: dto.isActive } : {}),
      is_published: dto.isActive ?? true,
      supplier_available: true,
      ...(dto.displayOrder !== undefined ? { display_order: dto.displayOrder } : {}),
    };
  }

  async create(dto: CreatePackageDto) {
    const { data, error } = await this.supabase.client
      .from('packages')
      .insert(this.mapCreate(dto))
      .select()
      .single();

    if (error) this.handleWriteError('Create package', error);
    return data;
  }

  async findAll(filters: PackageListFilters = {}) {
    const safeLimit = Number.isFinite(filters.limit)
      ? Math.min(Math.max(Math.trunc(filters.limit!), 1), 100)
      : 20;
    const safePage = Number.isFinite(filters.page)
      ? Math.max(Math.trunc(filters.page!), 1)
      : 1;
    const from = (safePage - 1) * safeLimit;
    const to = from + safeLimit - 1;

    let query = this.supabase.client
      .from('packages')
      .select('*, games(id, name, slug)', { count: 'exact' })
      .order('display_order', { ascending: true })
      .order('created_at', { ascending: false })
      .range(from, to);

    if (filters.gameId) query = query.eq('game_id', filters.gameId);
    if (filters.isActive !== undefined) {
      query = query.eq('is_active', filters.isActive);
    }

    const search = filters.search?.trim().replace(/[^A-Za-z0-9 ._-]/g, '');
    if (search) query = query.ilike('name', `%${search}%`);

    const { data, error, count } = await query;
    if (error) this.fail('List packages', error);

    return {
      data,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total: count ?? 0,
        totalPages: count ? Math.ceil(count / safeLimit) : 0,
      },
    };
  }

  async findOne(id: string) {
    const { data, error } = await this.supabase.client
      .from('packages')
      .select('*, games(id, name, slug)')
      .eq('id', id)
      .maybeSingle();

    if (error) this.fail('Fetch package', error);
    if (!data) throw new NotFoundException('Package not found');
    return data;
  }

  async update(id: string, dto: UpdatePackageDto) {
    const updateData: Record<string, unknown> = {};

    if (dto.gameId !== undefined) {
      await this.assertGameCanChange(id, dto.gameId);
      updateData.game_id = dto.gameId;
    }
    if (dto.name !== undefined) updateData.name = dto.name;
    if (dto.description !== undefined) updateData.description = dto.description || null;
    if (dto.price !== undefined) updateData.price = dto.price;
    if (dto.sellingPrice !== undefined) {
      updateData.selling_price = dto.sellingPrice;
      // An explicit price edit from the legacy Packages screen is a manual
      // override; automatic supplier sync must not overwrite it later.
      updateData.pricing_mode = 'MANUAL';
    }
    if (dto.currency !== undefined) updateData.currency = dto.currency;
    if (dto.region !== undefined) updateData.region = dto.region || null;
    if (dto.packageIdentifier !== undefined) {
      updateData.package_identifier = dto.packageIdentifier || null;
    }
    if (dto.isActive !== undefined) {
      updateData.is_active = dto.isActive;
      updateData.is_published = dto.isActive;
    }
    if (dto.displayOrder !== undefined) {
      updateData.display_order = dto.displayOrder;
    }

    if (Object.keys(updateData).length === 0) {
      throw new BadRequestException('No fields provided to update');
    }

    updateData.updated_at = new Date().toISOString();

    const { data, error } = await this.supabase.client
      .from('packages')
      .update(updateData)
      .eq('id', id)
      .select()
      .maybeSingle();

    if (error) this.handleWriteError('Update package', error);
    if (!data) throw new NotFoundException('Package not found');
    return data;
  }

  /**
   * A supplier package is bought for the game it was imported into: moving
   * it to another game would charge for one game and deliver another's
   * top-up. Only packages added by hand can change game.
   */
  private async assertGameCanChange(id: string, gameId: string) {
    const { data, error } = await this.supabase.client
      .from('packages')
      .select('game_id, supplier_product_key')
      .eq('id', id)
      .maybeSingle();
    if (error) this.fail('Fetch package', error);
    if (!data) throw new NotFoundException('Package not found');
    if (data.game_id !== gameId && data.supplier_product_key) {
      throw new BadRequestException(
        'This package comes from the supplier for its game and cannot be moved to another game.',
      );
    }
  }

  async setActive(id: string, isActive: boolean) {
    const { data, error } = await this.supabase.client
      .from('packages')
      .update({
        is_active: isActive,
        is_published: isActive,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select()
      .maybeSingle();

    if (error) this.fail('Update package status', error);
    if (!data) throw new NotFoundException('Package not found');
    return data;
  }

  async reorder(items: PackageOrderItemDto[]) {
    for (const item of items) {
      const { error } = await this.supabase.client
        .from('packages')
        .update({
          display_order: item.displayOrder,
          updated_at: new Date().toISOString(),
        })
        .eq('id', item.id);

      if (error) this.fail('Reorder packages', error);
    }
    return { updated: items.length };
  }

  async listActiveForGame(gameId: string) {
    // The game check, its packages and its extra regions load together.
    const [gameResult, packagesResult, extraByGame] = await Promise.all([
      this.supabase.client
        .from('games')
        .select('id, is_active, is_published')
        .eq('id', gameId)
        .maybeSingle(),
      this.supabase.client
        .from('packages')
        .select(SELLABLE_PACKAGE_FIELDS)
        .eq('game_id', gameId)
        .eq('is_active', true)
        .eq('is_published', true)
        .eq('supplier_available', true)
        .gt('selling_price', 0)
        // Customers see packages cheapest first.
        .order('selling_price', { ascending: true })
        .order('display_order', { ascending: true }),
      loadRegionRules(this.supabase.client, [gameId]),
    ]);

    const game = gameResult.data;
    if (gameResult.error) this.fail('Fetch game', gameResult.error);
    if (!game || !game.is_active || game.is_published === false) {
      throw new NotFoundException('Game not found');
    }
    if (packagesResult.error) this.fail('List packages', packagesResult.error);
    const extra = extraByGame.get(gameId) ?? [];
    return publicSellablePackages((packagesResult.data ?? []) as any[], (pkg) => isSellablePackage(pkg, extra));
  }

  /**
   * Admin view: each game with its Bangladesh and global packages.
   * By default only switched-on games and switched-on packages are shown.
   */
  async listByGame(options: { includeInactive?: boolean; search?: string } = {}) {
    let gamesQuery = this.supabase.client
      .from('games')
      .select('id, name, slug, image_url, is_active, is_published, display_order')
      .order('display_order', { ascending: true })
      .order('name', { ascending: true });
    // "Active" means on sale: active and published, as on the Games page.
    if (!options.includeInactive) {
      gamesQuery = gamesQuery.eq('is_active', true).eq('is_published', true);
    }
    const { data: games, error: gamesError } = await gamesQuery;
    if (gamesError) this.fail('List games', gamesError);

    const gameIds = ((games ?? []) as any[]).map((g) => g.id);
    if (gameIds.length === 0) return { data: [], totals: { games: 0, packages: 0, hiddenForeign: 0 } };

    let packagesQuery = this.supabase.client
      .from('packages')
      .select(
        'id, game_id, name, description, price, supplier_price, selling_price, currency, region, package_identifier, supplier_product_key, supplier_available, pricing_mode, is_active, is_published, display_order, created_at, updated_at',
      )
      .in('game_id', gameIds)
      .order('display_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (!options.includeInactive) packagesQuery = packagesQuery.eq('is_active', true);
    const { data: packages, error: packagesError } = await packagesQuery;
    if (packagesError) this.fail('List packages', packagesError);

    const search = options.search?.trim().toLowerCase();
    const extraByGame = await loadRegionRules(this.supabase.client, gameIds);
    const byGame = new Map<string, any[]>();
    let hiddenForeign = 0;
    for (const pkg of (packages ?? []) as any[]) {
      if (!isSellablePackage(pkg, extraByGame.get(pkg.game_id) ?? [])) {
        hiddenForeign += 1;
        continue;
      }
      if (search && !String(pkg.name ?? '').toLowerCase().includes(search)) continue;
      const list = byGame.get(pkg.game_id) ?? [];
      list.push(pkg);
      byGame.set(pkg.game_id, list);
    }

    const data = ((games ?? []) as any[])
      .map((game) => ({ game, packages: byGame.get(game.id) ?? [] }))
      // Every active game is listed, even with no packages yet, so this page
      // shows the same games as the Games page.
      .filter((row) => row.packages.length > 0 || !search);
    return {
      data,
      totals: {
        games: data.length,
        packages: data.reduce((sum, row) => sum + row.packages.length, 0),
        hiddenForeign,
      },
    };
  }

  async remove(id: string) {
    const { data, error } = await this.supabase.client
      .from('packages')
      .delete()
      .eq('id', id)
      .select('id')
      .maybeSingle();

    if (error) {
      if (error.code === '23503') {
        throw new ConflictException(
          'This package has order history and cannot be deleted. Deactivate it instead.',
        );
      }
      this.fail('Delete package', error);
    }
    if (!data) throw new NotFoundException('Package not found');
    return { message: 'Package deleted successfully' };
  }
}
