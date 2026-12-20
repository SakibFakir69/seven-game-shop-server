import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';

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
      description: dto.description ?? null,
      price: dto.price ?? 0,
      selling_price: dto.sellingPrice,
      currency: dto.currency ?? 'BDT',
      region: dto.region ?? null,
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

    if (dto.gameId !== undefined) updateData.game_id = dto.gameId;
    if (dto.name !== undefined) updateData.name = dto.name;
    if (dto.description !== undefined) updateData.description = dto.description;
    if (dto.price !== undefined) updateData.price = dto.price;
    if (dto.sellingPrice !== undefined) {
      updateData.selling_price = dto.sellingPrice;
      // An explicit price edit from the legacy Packages screen is a manual
      // override; automatic supplier sync must not overwrite it later.
      updateData.pricing_mode = 'MANUAL';
    }
    if (dto.currency !== undefined) updateData.currency = dto.currency;
    if (dto.region !== undefined) updateData.region = dto.region;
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
    const { data: game, error: gameError } = await this.supabase.client
      .from('games')
      .select('id, is_active, is_published')
      .eq('id', gameId)
      .maybeSingle();

    if (gameError) this.fail('Fetch game', gameError);
    if (!game || !game.is_active || game.is_published === false) {
      throw new NotFoundException('Game not found');
    }

    const { data, error } = await this.supabase.client
      .from('packages')
      .select(PUBLIC_PACKAGE_FIELDS)
      .eq('game_id', gameId)
      .eq('is_active', true)
      .eq('is_published', true)
      .eq('supplier_available', true)
      .gt('selling_price', 0)
      .order('display_order', { ascending: true })
      .order('created_at', { ascending: true });

    if (error) this.fail('List packages', error);
    return data;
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
