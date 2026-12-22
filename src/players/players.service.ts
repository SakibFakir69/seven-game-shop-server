import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';

import { SupabaseService } from '../supabase/supabase.service.js';
import {
  PlayerLookupService,
  type LookupGame,
  type PlayerLookupResult,
} from './player-lookup.service.js';
import type { VerifyPlayerDto } from './dto/verify-player.dto.js';

/** Player-ID format rules per game slug, checked before any live lookup. */
type UidRule = { pattern: RegExp; hint: string };

const UID_RULES: Record<string, UidRule> = {
  mlbb: { pattern: /^\d{6,12}$/, hint: '6-12 digits' },
  'mobile-legends': { pattern: /^\d{6,12}$/, hint: '6-12 digits' },
  'free-fire': { pattern: /^\d{6,15}$/, hint: '6-15 digits' },
  freefire: { pattern: /^\d{6,15}$/, hint: '6-15 digits' },
  ff: { pattern: /^\d{6,15}$/, hint: '6-15 digits' },
  'pubg-mobile': { pattern: /^\d{6,12}$/, hint: '6-12 digits' },
  roblox: {
    pattern: /^(\d{1,19}|[A-Za-z0-9_]{3,20})$/,
    hint: 'a Roblox username or user ID',
  },
};

const DEFAULT_UID_RULE: UidRule = {
  pattern: /^[A-Za-z0-9_-]{4,24}$/,
  hint: '4-24 letters or numbers',
};

const MAX_LOOKUPS_PER_WINDOW = 20;
const LOOKUP_WINDOW_MS = 60_000;

@Injectable()
export class PlayersService {
  private readonly lookups = new Map<string, { count: number; resetAt: number }>();
  private readonly logger = new Logger(PlayersService.name);

  constructor(
    private readonly supabase: SupabaseService,
    @Optional() private readonly players?: PlayerLookupService,
  ) {}

  private fail(action: string, error: unknown): never {
    const message =
      typeof error === 'object' && error && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    this.logger.error(`${action} failed: ${message}`);
    throw new InternalServerErrorException(
      'Unable to verify the player right now',
    );
  }

  /**
   * Check the ID format, then look the player up. Used by both the checkout
   * preview and order creation, so a client cannot skip the check.
   */
  async checkPlayer(
    game: LookupGame & { name: string },
    playerId: string,
    serverId?: string | null,
  ): Promise<PlayerLookupResult> {
    const rule = UID_RULES[game.slug] ?? DEFAULT_UID_RULE;
    if (!rule.pattern.test(playerId)) {
      throw new BadRequestException(
        `UID does not look right for ${game.name} — expected ${rule.hint}`,
      );
    }
    const result = (await this.players?.lookup(game, playerId, serverId)) ?? {
      status: 'unavailable' as const,
      username: null,
      region: null,
    };
    if (result.status === 'not_found') {
      throw new BadRequestException(
        `Player not found in ${game.name}. Check the ID and try again.`,
      );
    }
    return result;
  }

  /**
   * Step 2 of checkout: confirm the typed UID belongs to an active game before
   * an order is created. Returns the canonical game name the UI displays back
   * to the customer.
   */
  /** Lookups cost money, so each customer gets a few per minute. */
  private assertLookupAllowed(userId: string) {
    const now = Date.now();
    const entry = this.lookups.get(userId);
    if (!entry || entry.resetAt <= now) {
      this.lookups.set(userId, { count: 1, resetAt: now + LOOKUP_WINDOW_MS });
      if (this.lookups.size > 5000) {
        for (const [key, value] of this.lookups) {
          if (value.resetAt <= now) this.lookups.delete(key);
        }
      }
      return;
    }
    entry.count += 1;
    if (entry.count > MAX_LOOKUPS_PER_WINDOW) {
      throw new HttpException(
        'Too many player checks. Please wait a minute and try again.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  async verify(dto: VerifyPlayerDto, userId: string) {
    if (userId) this.assertLookupAllowed(userId);
    const gameId = dto.gameId?.trim();
    const slug = dto.slug?.trim().toLowerCase();

    if (!gameId && !slug) {
      throw new BadRequestException('gameId or slug is required');
    }

    let query = this.supabase.client
      .from('games')
      .select(
        'id, name, slug, supplier_game_slug, is_active, is_published, requires_uid, requires_server_id',
      );
    query = gameId ? query.eq('id', gameId) : query.eq('slug', slug!);

    const { data: game, error } = await query.maybeSingle();
    if (error) this.fail('Fetch game for verification', error);
    if (!game) throw new NotFoundException('Game not found');
    if (game.is_active === false || game.is_published === false) {
      throw new BadRequestException('Game is not available');
    }

    const playerId = dto.playerId?.trim() ?? '';
    const serverId = dto.serverId?.trim() ?? '';

    if (game.requires_uid) {
      if (!playerId) {
        throw new BadRequestException('Player UID is required for this game');
      }
    }

    if (game.requires_server_id && !serverId) {
      throw new BadRequestException('Server ID is required for this game');
    }

    const player = game.requires_uid
      ? await this.checkPlayer(game, playerId, serverId)
      : null;

    this.logger.log(`Player verified for ${game.slug} (customer ${userId})`);

    return {
      // Kept for existing clients: the ID is acceptable, not that it has a name.
      verified: true,
      /** Only true when the game returned the name shown in `username`. */
      usernameVerified: player?.status === 'found',
      username: player?.username ?? null,
      playerRegion: player?.region ?? null,
      verifiedAt: new Date().toISOString(),
      game: {
        id: game.id,
        name: game.name,
        slug: game.slug,
        requires_uid: game.requires_uid,
        requires_server_id: game.requires_server_id,
      },
      playerId: playerId || null,
      serverId: serverId || null,
    };
  }
}
