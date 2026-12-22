import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';

import { SupabaseService } from '../supabase/supabase.service.js';
import { forgetProfile } from '../supabase/supabase.strategy.js';

export interface CreateAdminInput {
  email: string;
  password: string;
  name: string;
  role: 'admin' | 'super_admin';
}

export interface UpdateAdminInput {
  name?: string;
  role?: 'admin' | 'super_admin';
  status?: 'active' | 'suspended';
}

@Injectable()
export class AdminUsersService {
  constructor(private readonly supabase: SupabaseService) {}

  private fail(action: string, error: unknown): never {
    const message =
      typeof error === 'object' && error && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    throw new InternalServerErrorException(`Unable to ${action} admin user right now (${message})`);
  }

  private async findAdmin(id: string) {
    const { data, error } = await this.supabase.client
      .from('users')
      .select('*')
      .eq('id', id)
      .in('role', ['admin', 'super_admin'])
      .maybeSingle();
    if (error) this.fail('load', error);
    if (!data) throw new NotFoundException('Admin user not found');
    return data;
  }

  private async countActiveSuperAdmins(excludeId?: string) {
    let query = this.supabase.client
      .from('users')
      .select('id', { count: 'exact', head: true })
      .eq('role', 'super_admin')
      .eq('is_deleted', false)
      .eq('status', 'active');
    if (excludeId) query = query.neq('id', excludeId);
    const { count, error } = await query;
    if (error) this.fail('count super admins', error);
    return count ?? 0;
  }

  async list(filters: {
    search?: string;
    role?: string;
    status?: string;
    page?: number;
    limit?: number;
  } = {}) {
    const safeLimit = Number.isFinite(filters.limit)
      ? Math.min(Math.max(Math.trunc(filters.limit!), 1), 100)
      : 20;
    const safePage = Number.isFinite(filters.page)
      ? Math.max(Math.trunc(filters.page!), 1)
      : 1;
    const from = (safePage - 1) * safeLimit;
    const to = from + safeLimit - 1;

    let query = this.supabase.client
      .from('users')
      .select('id, email, name, avatar_url, role, status, is_deleted, created_at, updated_at', {
        count: 'exact',
      })
      .in('role', ['admin', 'super_admin'])
      .eq('is_deleted', false)
      .order('created_at', { ascending: false })
      .range(from, to);

    if (filters.role && ['admin', 'super_admin'].includes(filters.role)) {
      query = query.eq('role', filters.role);
    }
    if (filters.status && ['active', 'suspended'].includes(filters.status)) {
      query = query.eq('status', filters.status).eq('is_deleted', false);
    }
    const search = filters.search?.trim().replace(/[^A-Za-z0-9@._ -]/g, '');
    if (search) {
      query = query.or(`email.ilike.%${search}%,name.ilike.%${search}%`);
    }

    const [listResult, allResult] = await Promise.all([
      query,
      this.supabase.client
        .from('users')
        .select('id, role, status, is_deleted')
        .in('role', ['admin', 'super_admin'])
        .limit(5000),
    ]);
    if (listResult.error) this.fail('list', listResult.error);
    if (allResult.error) this.fail('load stats', allResult.error);

    const all = (allResult.data ?? []).filter((u: any) => !u.is_deleted);
    return {
      data: listResult.data ?? [],
      pagination: {
        page: safePage,
        limit: safeLimit,
        total: listResult.count ?? 0,
        totalPages: listResult.count ? Math.ceil(listResult.count / safeLimit) : 0,
      },
      stats: {
        total: all.length,
        superAdmins: all.filter((u: any) => u.role === 'super_admin').length,
        admins: all.filter((u: any) => u.role === 'admin').length,
        active: all.filter((u: any) => u.status === 'active').length,
      },
    };
  }

  async create(dto: CreateAdminInput) {
    const email = dto.email.trim().toLowerCase();
    const { data: existing, error: existingError } = await this.supabase.client
      .from('users')
      .select('id')
      .ilike('email', email)
      .maybeSingle();
    if (existingError) this.fail('check email', existingError);
    if (existing) throw new ConflictException('A user with this email already exists');

    const authClient = this.supabase.client;
    const { data: created, error: authError } = await authClient.auth.admin.createUser({
      email,
      password: dto.password,
      email_confirm: true,
      user_metadata: { full_name: dto.name.trim() },
    });
    if (authError || !created?.user) {
      throw new BadRequestException(authError?.message || 'Unable to create auth account');
    }

    const now = new Date().toISOString();
    const { data: profile, error: insertError } = await this.supabase.client
      .from('users')
      .insert({
        id: created.user.id,
        google_id: created.user.id,
        email,
        name: dto.name.trim(),
        avatar_url: null,
        role: dto.role,
        status: 'active',
        is_deleted: false,
        terms_accepted: true,
        terms_accepted_at: now,
      })
      .select('id, email, name, avatar_url, role, status, is_deleted, created_at, updated_at')
      .single();

    if (insertError) {
      // Keep auth and profile tables consistent if the profile insert failed.
      await authClient.auth.admin.deleteUser(created.user.id).catch(() => undefined);
      this.fail('create', insertError);
    }
    return profile;
  }

  async update(id: string, dto: UpdateAdminInput, actorId: string) {
    const target = await this.findAdmin(id);

    if (id === actorId && dto.role === 'admin' && target.role === 'super_admin') {
      throw new BadRequestException('You cannot remove your own super admin role');
    }
    if (id === actorId && dto.status === 'suspended') {
      throw new BadRequestException('You cannot suspend your own account');
    }

    const losingSuperAdmin =
      target.role === 'super_admin' &&
      !target.is_deleted &&
      ((dto.role !== undefined && dto.role !== 'super_admin') ||
        (dto.status !== undefined && dto.status !== 'active'));
    if (losingSuperAdmin && (await this.countActiveSuperAdmins(id)) === 0) {
      throw new BadRequestException('At least one active super admin is required');
    }

    const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (dto.name !== undefined) updates.name = dto.name.trim();
    if (dto.role !== undefined) updates.role = dto.role;
    if (dto.status !== undefined) updates.status = dto.status;

    const { data, error } = await this.supabase.client
      .from('users')
      .update(updates)
      .eq('id', id)
      .select('id, email, name, avatar_url, role, status, is_deleted, created_at, updated_at')
      .maybeSingle();
    if (error) this.fail('update', error);
    forgetProfile(id);
    if (!data) throw new NotFoundException('Admin user not found');
    return data;
  }

  async resetPassword(id: string, newPassword: string) {
    await this.findAdmin(id);
    const { error } = await this.supabase.client.auth.admin.updateUserById(id, {
      password: newPassword,
    });
    if (error) throw new BadRequestException(error.message || 'Unable to reset password');
    return { updated: true };
  }

  async remove(id: string, actorId: string) {
    const target = await this.findAdmin(id);
    if (id === actorId) throw new BadRequestException('You cannot delete your own account');
    if (
      target.role === 'super_admin' &&
      !target.is_deleted &&
      target.status === 'active' &&
      (await this.countActiveSuperAdmins(id)) === 0
    ) {
      throw new BadRequestException('At least one active super admin is required');
    }

    const { error: authError } = await this.supabase.client.auth.admin.deleteUser(id);
    if (authError && !/not found/i.test(authError.message)) {
      throw new BadRequestException(authError.message || 'Unable to delete auth account');
    }

    const { error } = await this.supabase.client
      .from('users')
      .update({
        is_deleted: true,
        status: 'suspended',
        updated_at: new Date().toISOString(),
      })
      .eq('id', id);
    if (error) this.fail('delete', error);
    forgetProfile(id);
    return { deleted: true, id };
  }
}
