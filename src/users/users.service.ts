import {
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { UserProfile } from './types/profile.type.js';
import { UpdateProfileDto } from './dto/update-profile.dto.js';
import { getSupabaseAdmin } from '../supabase/supabase-admin.js';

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
    googleId: string | undefined,
    name?: string,
    avatarUrl?: string,
    termsAccepted?: boolean,
    termsAcceptedAt?: string,
  ): Promise<UserProfile> {
    const normalizedEmail = email?.trim();

    if (!normalizedEmail) {
      throw new UnauthorizedException(
        'The Google account did not return an email address.',
      );
    }

    const resolvedGoogleId = await this.resolveGoogleId(userId, googleId);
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
      if (name && existing.name !== name) updates.name = name;
      if (avatarUrl && existing.avatar_url !== avatarUrl) {
        updates.avatar_url = avatarUrl;
      }
      if (existing.google_id !== resolvedGoogleId) {
        updates.google_id = resolvedGoogleId;
      }
      if (termsAccepted && !existing.terms_accepted) {
        updates.terms_accepted = true;
        updates.terms_accepted_at =
          termsAcceptedAt ?? new Date().toISOString();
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
        name: name ?? null,
        avatar_url: avatarUrl ?? null,
        role: 'customer',
        status: 'active',
        is_deleted: false,
        terms_accepted: termsAccepted ?? false,
        terms_accepted_at: termsAccepted
          ? (termsAcceptedAt ?? new Date().toISOString())
          : null,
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
  private async resolveGoogleId(
    userId: string,
    provided?: string,
  ): Promise<string> {
    const trimmed = provided?.trim();
    if (trimmed) return trimmed;

    const { data, error } = await getSupabaseAdmin().auth.admin.getUserById(
      userId,
    );

    if (error || !data?.user) {
      throw new UnauthorizedException('Could not resolve the Google account.');
    }

    const identity = data.user.identities?.find(
      (item) => item.provider === 'google',
    );

    const identityId =
      identity?.id ??
      (identity?.identity_data && typeof identity.identity_data === 'object'
        ? (identity.identity_data as Record<string, unknown>).sub
        : undefined);

    if (typeof identityId !== 'string' || !identityId) {
      throw new UnauthorizedException('Could not resolve the Google account.');
    }

    return identityId;
  }
}
