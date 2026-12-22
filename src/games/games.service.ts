import {
  Injectable,
  BadRequestException,
  NotFoundException,
  InternalServerErrorException,
  Logger,
  Optional,
} from '@nestjs/common';

import { isSellablePackage, loadRegionRules } from '../pricing/package-region.js';
import { PricingService } from '../pricing/pricing.service.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import { uploadPublicImage } from '../supabase/storage.util.js';
import { publicSellablePackages, SELLABLE_PACKAGE_FIELDS } from '../packages/packages.service.js';
import {
  emptyCounts,
  loadPackageCounts,
  type GamePackageCounts,
} from '../packages/package-stats.js';
import { CreateGameDto } from './dto/create-game.dto.js';
import { UpdateGameDto } from './dto/update-game.dto.js';
import { GameOrderItemDto } from './dto/reorder-games.dto.js';

export const PUBLIC_GAME_FIELDS =
  'id, name, slug, description, image_url, is_active, display_order, requires_uid, requires_server_id, requires_account, created_at, updated_at';

@Injectable()
export class GamesService {
  private readonly logger = new Logger(GamesService.name);

  constructor(
    private readonly supabase: SupabaseService,
    @Optional() private readonly pricing?: PricingService,
  ) {}

  private async wasActive(id: string): Promise<boolean> {
    const { data } = await this.supabase.client
      .from('games')
      .select('is_active, is_published')
      .eq('id', id)
      .maybeSingle();
    return Boolean(data?.is_active) && data?.is_published !== false;
  }

  /** Turning a game on brings in its supplier packages (switched off, unpriced). */
  private async withActivationSync(game: any, wasOn: boolean) {
    if (wasOn || !this.pricing || !game?.is_active || !game.supplier_game_slug) return game;
    const { sync, syncError } = await this.pricing.syncOnActivate(game.id);
    if (syncError) this.logger.warn(`Sync on activate failed for ${game.slug}: ${syncError}`);
    return { ...game, packages_imported: sync?.packagesCreated ?? 0, sync_error: syncError };
  }

  private fail(action: string, error: unknown): never {
    const message =
      typeof error === 'object' && error && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    this.logger.error(`${action} failed: ${message}`);
    throw new InternalServerErrorException('Unable to process game right now');
  }

  private mapCreate(dto: CreateGameDto) {
    return {
      name: dto.name,
      slug: dto.slug,
      description: dto.description ?? null,
      image_url: dto.imageUrl ?? null,
      ...(dto.isActive !== undefined ? { is_active: dto.isActive } : {}),
      // Admin-created games follow their active flag; supplier imports set
      // is_published=false explicitly and never pass through this DTO.
      is_published: dto.isActive ?? true,
      ...(dto.displayOrder !== undefined ? { display_order: dto.displayOrder } : {}),
      ...(dto.requiresUid !== undefined ? { requires_uid: dto.requiresUid } : {}),
      ...(dto.requiresServerId !== undefined
        ? { requires_server_id: dto.requiresServerId }
        : {}),
    };
  }

  async create(dto: CreateGameDto) {
    const { data, error } = await this.supabase.client
      .from('games')
      .insert(this.mapCreate(dto))
      .select()
      .single();

    if (error) {
      if (error.code === '23505') {
        throw new BadRequestException('Game slug already exists');
      }
      this.fail('Create game', error);
    }

    return data;
  }

  async findAll() {
    const { data, error } = await this.supabase.client
      .from('games')
      .select('*')
      .order('display_order', { ascending: true })
      .order('created_at', { ascending: false });

    if (error) this.fail('List games', error);
    const games = (data ?? []) as any[];

    // Same package counts as the Packages and Pricing pages.
    let counts = new Map<string, GamePackageCounts>();
    try {
      counts = await loadPackageCounts(this.supabase.client, games.map((g) => g.id));
    } catch (err) {
      this.fail('Count packages', err as any);
    }
    return games.map((game) => {
      const c = counts.get(game.id) ?? emptyCounts();
      return {
        ...game,
        package_count: c.total,
        active_package_count: c.active,
        live_package_count: c.live,
      };
    });
  }

  async findActive() {
    const { data, error } = await this.supabase.client
      .from('games')
      .select(PUBLIC_GAME_FIELDS)
      .eq('is_active', true)
      .eq('is_published', true)
      .order('display_order', { ascending: true })
      .order('created_at', { ascending: true });

    if (error) this.fail('List active games', error);
    const games = (data ?? []) as any[];

    // A game with nothing to buy is not shown, for example one just turned
    // on whose prices are not set yet.
    let counts = new Map<string, GamePackageCounts>();
    try {
      counts = await loadPackageCounts(this.supabase.client, games.map((g) => g.id));
    } catch (err) {
      this.fail('Count packages', err as any);
    }
    return games.filter((game) => (counts.get(game.id)?.live ?? 0) > 0);
  }

  async findOne(id: string) {
    const { data, error } = await this.supabase.client
      .from('games')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error) this.fail('Fetch game', error);
    if (!data) throw new NotFoundException('Game not found');
    return data;
  }

  async findBySlug(slug: string) {
    const { data: game, error } = await this.supabase.client
      .from('games')
      .select(PUBLIC_GAME_FIELDS)
      .eq('slug', slug)
      .eq('is_active', true)
      .eq('is_published', true)
      .maybeSingle();

    if (error) this.fail('Fetch game', error);
    if (!game) throw new NotFoundException('Game not found');

    // Packages and the game's extra regions load together.
    const [{ data: packages, error: packageError }, extraByGame] = await Promise.all([
      this.supabase.client
      .from('packages')
      .select(SELLABLE_PACKAGE_FIELDS)
      .eq('game_id', game.id)
      .eq('is_active', true)
      .eq('is_published', true)
      .eq('supplier_available', true)
      .gt('selling_price', 0)
      // Customers see packages cheapest first.
      .order('selling_price', { ascending: true })
      .order('display_order', { ascending: true }),
      loadRegionRules(this.supabase.client, [game.id]),
    ]);

    if (packageError) this.fail('List packages', packageError);

    // Bangladesh-server and global packages, plus regions allowed for this game.
    const extra = extraByGame.get(game.id) ?? [];
    const sellable = publicSellablePackages((packages ?? []) as any[], (pkg) => isSellablePackage(pkg, extra));
    // A game with nothing to buy is not shown, same as in the game list.
    if (sellable.length === 0) throw new NotFoundException('Game not found');
    return { ...game, packages: sellable };
  }

  async update(id: string, dto: UpdateGameDto) {
    const updateData: Record<string, unknown> = {};
    // Packages come in only when the game goes from off to on.
    const wasOn = dto.isActive === true ? await this.wasActive(id) : true;

    if (dto.name !== undefined) updateData.name = dto.name;
    if (dto.slug !== undefined) updateData.slug = dto.slug;
    if (dto.description !== undefined) updateData.description = dto.description;
    if (dto.imageUrl !== undefined) updateData.image_url = dto.imageUrl;
    if (dto.isActive !== undefined) {
      updateData.is_active = dto.isActive;
      updateData.is_published = dto.isActive;
    }
    if (dto.displayOrder !== undefined) updateData.display_order = dto.displayOrder;
    if (dto.requiresUid !== undefined) updateData.requires_uid = dto.requiresUid;
    if (dto.requiresServerId !== undefined) {
      updateData.requires_server_id = dto.requiresServerId;
    }

    if (Object.keys(updateData).length === 0) {
      throw new BadRequestException('No fields provided to update');
    }

    updateData.updated_at = new Date().toISOString();

    const { data, error } = await this.supabase.client
      .from('games')
      .update(updateData)
      .eq('id', id)
      .select()
      .maybeSingle();

    if (error) {
      if (error.code === '23505') {
        throw new BadRequestException('Game slug already exists');
      }
      this.fail('Update game', error);
    }
    if (!data) throw new NotFoundException('Game not found');
    return dto.isActive === true ? this.withActivationSync(data, wasOn) : data;
  }

  async setActive(id: string, isActive: boolean) {
    const wasOn = isActive ? await this.wasActive(id) : true;
    const { data, error } = await this.supabase.client
      .from('games')
      .update({
        // Active and published move together, so a game is on sale or not.
        is_active: isActive,
        is_published: isActive,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select()
      .maybeSingle();

    if (error) this.fail('Update game status', error);
    if (!data) throw new NotFoundException('Game not found');
    return isActive ? this.withActivationSync(data, wasOn) : data;
  }

  async reorder(items: GameOrderItemDto[]) {
    for (const item of items) {
      const { error } = await this.supabase.client
        .from('games')
        .update({
          display_order: item.displayOrder,
          updated_at: new Date().toISOString(),
        })
        .eq('id', item.id);

      if (error) this.fail('Reorder games', error);
    }
    return { updated: items.length };
  }

  async uploadImage(id: string, file: Express.Multer.File | undefined) {
    await this.findOne(id);
    const imageUrl = await uploadPublicImage(file, 'games');

    const { data, error } = await this.supabase.client
      .from('games')
      .update({ image_url: imageUrl, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .maybeSingle();

    if (error) this.fail('Update game image', error);
    if (!data) throw new NotFoundException('Game not found');
    return data;
  }

  async remove(id: string) {
    const { data, error } = await this.supabase.client
      .from('games')
      .delete()
      .eq('id', id)
      .select('id')
      .maybeSingle();

    if (error) this.fail('Delete game', error);
    if (!data) throw new NotFoundException('Game not found');
    return { message: 'Game deleted successfully' };
  }
}
