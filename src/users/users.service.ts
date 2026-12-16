import {
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { UserProfile } from './types/profile.type.js';
import { UpdateProfileDto } from './dto/update-profile.dto.js';
import { getSupabaseAdmin } from '../supabase/supabase-admin.util.js';

@Injectable()
export class UsersService {
  private readonly table = 'users';

  async getProfile(userId: string): Promise<UserProfile> {
    const { data, error } = await getSupabaseAdmin()
      .from(this.table)
      .select('*')
      .eq('id', userId)
      .eq('is_deleted', false)
      .maybeSingle();

    if (error) throw new InternalServerErrorException(error.message);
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

    if (fetchError) throw new InternalServerErrorException(fetchError.message);

    if (existing) {
      if (existing.is_deleted) {
        throw new UnauthorizedException('This account has been deactivated.');
      }

      const updates: Record<string, unknown> = {};

      if (existing.email !== normalizedEmail) {
        updates.email = normalizedEmail;
      }
      if (safeName && existing.name !== safeName) updates.name = safeName;
      if (safeAvatarUrl && existing.avatar_url !== safeAvatarUrl) {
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

      if (error) throw new InternalServerErrorException(error.message);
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

    if (error) throw new InternalServerErrorException(error.message);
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

    if (error) throw new InternalServerErrorException(error.message);
    if (!data) throw new NotFoundException('User not found');
    return data;
  }

  async getRole(userId: string): Promise<string> {
    const { data, error } = await getSupabaseAdmin()
      .from(this.table)
      .select('role')
      .eq('id', userId)
      .eq('is_deleted', false)
      .maybeSingle();

    if (error) throw new InternalServerErrorException(error.message);
    if (!data) throw new NotFoundException('User not found');
    return data.role;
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
