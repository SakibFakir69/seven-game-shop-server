import { loadPackageCounts } from '../packages/package-stats.js';
import { dbError } from '../common/db-error.js';
import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { UserProfile } from './types/profile.type.js';
import { UpdateProfileDto } from './dto/update-profile.dto.js';
import { UpdateSettingsDto } from './dto/update-settings.dto.js';
import { getSupabaseAdmin } from '../supabase/supabase-admin.util.js';
import { publicBucket, uploadPublicImage } from '../supabase/storage.util.js';

/** Persisted customer preferences (`user_settings.preferences`). */
export interface UserSettingsPreferences {
  notify: {
    orderUpdates: boolean;
    promotions: boolean;
    announcements: boolean;
  };
}

const DEFAULT_SETTINGS: UserSettingsPreferences = {
  notify: { orderUpdates: true, promotions: true, announcements: true },
};

/** Game row shape returned by the My Games endpoints. */
export interface UserGameRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  image_url: string | null;
  is_active: boolean;
  display_order: number;
  requires_uid: boolean;
  requires_server_id: boolean;
  source: 'saved' | 'orders';
  saved_at: string | null;
}

const PROFILE_COLUMNS =
  'id, email, name, avatar_url, role, status, is_deleted, terms_accepted, terms_accepted_at, created_at, updated_at';

/** The storage path of a photo this user uploaded earlier, if the URL is one. */
export function ownAvatarPath(url: string | null | undefined, userId: string): string | null {
  if (!url) return null;
  const marker = `/storage/v1/object/public/${publicBucket()}/`;
  const at = url.indexOf(marker);
  if (at === -1) return null;
  const path = decodeURIComponent(url.slice(at + marker.length).split('?')[0]);
  return path.startsWith(`avatars/${userId}/`) && !path.includes('..') ? path : null;
}

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);
  private readonly table = 'users';

  async getProfile(userId: string): Promise<UserProfile> {
    // Explicit columns: internal ones (google_id, future fields) stay private.
    const { data, error } = await getSupabaseAdmin()
      .from(this.table)
      .select(PROFILE_COLUMNS)
      .eq('id', userId)
      .eq('is_deleted', false)
      .maybeSingle();

    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('User not found');
    return data;
  }

  async syncProfile(
    userId: string,
    email: string | undefined,
    name?: string,
    avatarUrl?: string,
    termsAccepted?: boolean,
    _termsAcceptedAt?: string,
  ): Promise<UserProfile> {
    const normalizedEmail = email?.trim();

    if (!normalizedEmail) {
      throw new UnauthorizedException(
        'The Google account did not return an email address.',
      );
    }

    const safeName =
      typeof name === 'string' && name.trim()
        ? name.trim().slice(0, 120)
        : undefined;
    const safeAvatarUrl = this.sanitizeAvatarUrl(avatarUrl);

    const resolvedGoogleId = await this.resolveGoogleId(userId);
    const supabase = getSupabaseAdmin();

    const { data: existing, error: fetchError } = await supabase
      .from(this.table)
      .select('*')
      .eq('id', userId)
      .maybeSingle();

    if (fetchError) throw dbError(fetchError);

    if (existing) {
      if (existing.is_deleted) {
        throw new UnauthorizedException('This account has been deactivated.');
      }

      const updates: Record<string, unknown> = {};

      if (existing.email !== normalizedEmail) {
        updates.email = normalizedEmail;
      }
      // Google fills these in once; after that the customer's own Profile
      // edits win, so a login does not undo them.
      if (safeName && !existing.name) updates.name = safeName;
      if (safeAvatarUrl && !existing.avatar_url) {
        updates.avatar_url = safeAvatarUrl;
      }
      if (existing.google_id !== resolvedGoogleId) {
        updates.google_id = resolvedGoogleId;
      }
      if (termsAccepted && !existing.terms_accepted) {
        updates.terms_accepted = true;
        updates.terms_accepted_at = new Date().toISOString();
      }

      // Nothing changed: skip the write on repeat logins.
      if (Object.keys(updates).length === 0) return existing;

      const { data, error } = await supabase
        .from(this.table)
        .update({ ...updates, updated_at: new Date().toISOString() })
        .eq('id', userId)
        .select()
        .single();

      if (error) throw dbError(error);
      return data;
    }

    const { data, error } = await supabase
      .from(this.table)
      .insert({
        id: userId,
        google_id: resolvedGoogleId,
        email: normalizedEmail,
        name: safeName ?? null,
        avatar_url: safeAvatarUrl ?? null,
        role: 'customer',
        status: 'active',
        is_deleted: false,
        terms_accepted: termsAccepted ?? false,
        terms_accepted_at: termsAccepted ? new Date().toISOString() : null,
      })
      .select()
      .single();

    if (error) throw dbError(error);
    return data;
  }

  async updateProfile(
    userId: string,
    dto: UpdateProfileDto,
  ): Promise<UserProfile> {
    const { data, error } = await getSupabaseAdmin()
      .from(this.table)
      .update({ ...dto, updated_at: new Date().toISOString() })
      .eq('id', userId)
      .eq('is_deleted', false)
      .select()
      .maybeSingle();

    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('User not found');
    return data;
  }

  /**
   * Stores a new profile photo under avatars/<userId>/ and points the
   * profile at it. The previous uploaded photo is deleted so storage stays
   * small; a Google photo URL is simply replaced.
   */
  async uploadAvatar(
    userId: string,
    file: Express.Multer.File | undefined,
  ): Promise<UserProfile> {
    if (!file) throw new BadRequestException('Choose a photo to upload.');
    const supabase = getSupabaseAdmin();

    const { data: existing, error: loadError } = await supabase
      .from(this.table)
      .select('avatar_url')
      .eq('id', userId)
      .eq('is_deleted', false)
      .maybeSingle();
    if (loadError) throw dbError(loadError);
    if (!existing) throw new NotFoundException('User not found');

    const url = await uploadPublicImage(file, `avatars/${userId}`);

    const { data, error } = await supabase
      .from(this.table)
      .update({ avatar_url: url, updated_at: new Date().toISOString() })
      .eq('id', userId)
      .eq('is_deleted', false)
      .select(PROFILE_COLUMNS)
      .maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('User not found');

    const oldPath = ownAvatarPath(existing.avatar_url, userId);
    if (oldPath) {
      const { error: removeError } = await supabase.storage.from(publicBucket()).remove([oldPath]);
      if (removeError) {
        this.logger.warn(`Old avatar for ${userId} was not deleted: ${removeError.message}`);
      }
    }
    return data;
  }

  async getRole(userId: string): Promise<string> {
    const { data, error } = await getSupabaseAdmin()
      .from(this.table)
      .select('role')
      .eq('id', userId)
      .eq('is_deleted', false)
      .maybeSingle();

    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('User not found');
    return data.role;
  }

  // ---------------------------------------------------------------------------
  // My Games — the customer's saved game shelf
  // ---------------------------------------------------------------------------

  /**
   * Games the customer plays: explicitly saved rows (`user_games`) merged
   * with every game they have ordered from (read-only history), so the shelf
   * is useful even before they save anything.
   */
  async listGames(userId: string): Promise<{ data: UserGameRow[] }> {
    const supabase = getSupabaseAdmin();

    const [savedResult, ordersResult] = await Promise.all([
      supabase
        .from('user_games')
        .select('game_id, created_at')
        .eq('user_id', userId),
      supabase
        .from('orders')
        .select('game_id')
        .eq('user_id', userId)
        .not('game_id', 'is', null),
    ]);

    // Degrade per-source: either table can be unavailable (user_games is a
    // new migration) — the other source still fills the shelf.
    if (savedResult.error) {
      this.logger.warn(`List user_games failed: ${savedResult.error.message}`);
    }
    if (ordersResult.error) {
      this.logger.warn(`List order games failed: ${ordersResult.error.message}`);
    }

    const savedAt = new Map<string, string>();
    for (const row of savedResult.data ?? []) {
      savedAt.set(row.game_id, row.created_at);
    }
    const orderedIds = new Set(
      (ordersResult.data ?? []).map((row) => row.game_id as string),
    );

    const allIds = [...new Set([...savedAt.keys(), ...orderedIds])];
    if (allIds.length === 0) return { data: [] };

    const { data: games, error } = await supabase
      .from('games')
      .select(
        'id, name, slug, description, image_url, is_active, is_published, display_order, requires_uid, requires_server_id, requires_account',
      )
      .in('id', allIds)
      .eq('is_active', true);
    if (error) {
      throw new InternalServerErrorException('Unable to load your games');
    }

    // Only games a customer can buy from right now, as in the game list.
    let counts = new Map<string, { live: number }>();
    try {
      counts = await loadPackageCounts(supabase, (games ?? []).map((g) => g.id));
    } catch {
      throw new InternalServerErrorException('Unable to load your games');
    }
    const onSale = (games ?? []).filter(
      (game) => game.is_published !== false && (counts.get(game.id)?.live ?? 0) > 0,
    );

    const rows: UserGameRow[] = onSale.map(({ is_published: _published, ...game }) => ({
      ...game,
      source: savedAt.has(game.id) ? ('saved' as const) : ('orders' as const),
      saved_at: savedAt.get(game.id) ?? null,
    }));

    // Saved games first (newest first), then games inferred from orders.
    rows.sort((a, b) => {
      if (a.source !== b.source) return a.source === 'saved' ? -1 : 1;
      if (a.source === 'saved') {
        return (b.saved_at ?? '').localeCompare(a.saved_at ?? '');
      }
      return a.name.localeCompare(b.name);
    });

    return { data: rows };
  }

  async addGame(userId: string, gameId: string) {
    const supabase = getSupabaseAdmin();

    const { data: game, error: gameError } = await supabase
      .from('games')
      .select('id, is_active')
      .eq('id', gameId)
      .maybeSingle();
    if (gameError) {
      throw new InternalServerErrorException('Unable to save your game');
    }
    if (!game || !game.is_active) throw new NotFoundException('Game not found');

    const { error } = await supabase.from('user_games').upsert(
      { user_id: userId, game_id: gameId },
      { onConflict: 'user_id,game_id', ignoreDuplicates: true },
    );
    if (error) {
      this.logger.error(`Add user game failed: ${error.message}`);
      throw new InternalServerErrorException('Unable to save your game right now');
    }

    return { ok: true, gameId };
  }

  async removeGame(userId: string, gameId: string) {
    const { error } = await getSupabaseAdmin()
      .from('user_games')
      .delete()
      .eq('user_id', userId)
      .eq('game_id', gameId);
    if (error) {
      this.logger.error(`Remove user game failed: ${error.message}`);
      throw new InternalServerErrorException(
        'Unable to remove the game right now',
      );
    }

    // Idempotent: removing a game that is already gone is still success.
    return { ok: true, gameId };
  }

  // ---------------------------------------------------------------------------
  // Settings — persisted per-user preferences
  // ---------------------------------------------------------------------------

  /** Stored preferences merged over defaults; a missing row/table reads as defaults. */
  async getSettings(userId: string): Promise<{ preferences: UserSettingsPreferences }> {
    const { data, error } = await getSupabaseAdmin()
      .from('user_settings')
      .select('preferences')
      .eq('user_id', userId)
      .maybeSingle();

    if (error) {
      // Settings are non-critical: the page still renders with defaults and
      // saving reports a clear error until the migration is applied.
      this.logger.warn(`Read user_settings failed: ${error.message}`);
      return { preferences: DEFAULT_SETTINGS };
    }

    const stored = (data?.preferences ?? {}) as Partial<UserSettingsPreferences>;
    return {
      preferences: {
        notify: { ...DEFAULT_SETTINGS.notify, ...stored.notify },
      },
    };
  }

  async saveSettings(userId: string, dto: UpdateSettingsDto) {
    const current = await this.getSettings(userId);
    const preferences: UserSettingsPreferences = {
      notify: { ...current.preferences.notify },
    };

    if (dto.notify) {
      if (typeof dto.notify.orderUpdates === 'boolean') {
        preferences.notify.orderUpdates = dto.notify.orderUpdates;
      }
      if (typeof dto.notify.promotions === 'boolean') {
        preferences.notify.promotions = dto.notify.promotions;
      }
      if (typeof dto.notify.announcements === 'boolean') {
        preferences.notify.announcements = dto.notify.announcements;
      }
    }

    const { error } = await getSupabaseAdmin()
      .from('user_settings')
      .upsert(
        {
          user_id: userId,
          preferences,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' },
      )
      .select('preferences')
      .single();

    if (error) {
      this.logger.error(`Save user_settings failed: ${error.message}`);
      throw new InternalServerErrorException('Unable to save settings right now');
    }

    // Return what we just wrote — no dependency on the round trip.
    return { preferences };
  }

  /**
   * "Sign out everywhere": GoTrue's global logout with the customer's own
   * access token revokes every refresh token they hold (all devices). The
   * caller then clears its local session cookie.
   */
  async revokeAllSessions(accessToken: string) {
    const { error } = await getSupabaseAdmin().auth.admin.signOut(
      accessToken,
      'global',
    );
    if (error) {
      this.logger.error(`Global sign-out failed: ${error.message}`);
      throw new InternalServerErrorException(
        'Unable to sign out other sessions right now',
      );
    }
    return { ok: true };
  }

  /**
   * Google's stable subject identifier. Supabase exposes it through the
   * provider identity, and also mirrors it into `user_metadata.sub` for
   * Google sign-ins. Fall back to the Admin API when the JWT omits it.
   */
  private sanitizeAvatarUrl(value: unknown): string | undefined {
    if (typeof value !== 'string' || !value.trim()) return undefined;
    try {
      const url = new URL(value.trim());
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        return undefined;
      }
      return url.toString().slice(0, 2048);
    } catch {
      return undefined;
    }
  }

  /**
   * Resolves the stable provider subject from Supabase's Auth admin API
   * instead of trusting mutable user_metadata (which users can edit).
   */
  private async resolveGoogleId(userId: string): Promise<string> {
    const { data, error } = await getSupabaseAdmin().auth.admin.getUserById(
      userId,
    );

    if (error || !data?.user) {
      throw new UnauthorizedException('Could not resolve the account.');
    }

    const identity = data.user.identities?.find(
      (item) => item.provider === 'google',
    );

    const identityId =
      identity?.id ??
      (identity?.identity_data && typeof identity.identity_data === 'object'
        ? (identity.identity_data as Record<string, unknown>).sub
        : undefined);

    // Non-Google accounts still get a stable unique id.
    return typeof identityId === 'string' && identityId ? identityId : userId;
  }
}
