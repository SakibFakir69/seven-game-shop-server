import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';

import { SupabaseService } from '../supabase/supabase.service.js';

export interface CouponInput {
  code?: string;
  description?: string;
  type?: 'percentage' | 'fixed';
  value?: number;
  minOrder?: number;
  maxDiscount?: number | null;
  usageLimit?: number;
  status?: 'active' | 'disabled';
  expiresAt?: string | null;
}

@Injectable()
export class CouponsService {
  constructor(private readonly supabase: SupabaseService) {}

  private fail(action: string, error: unknown): never {
    const message =
      typeof error === 'object' && error && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    if (typeof error === 'object' && error && 'code' in error && (error as any).code === '23505') {
      throw new ConflictException('A coupon with this code already exists');
    }
    throw new InternalServerErrorException(`Unable to ${action} coupon right now (${message})`);
  }

  private effectiveStatus(row: any): 'active' | 'disabled' | 'expired' {
    if (row.status === 'disabled') return 'disabled';
    if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return 'expired';
    return 'active';
  }

  private shape(row: any) {
    return {
      ...row,
      value: Number(row.value),
      min_order: Number(row.min_order),
      max_discount: row.max_discount === null || row.max_discount === undefined ? null : Number(row.max_discount),
      effective_status: this.effectiveStatus(row),
    };
  }

  async list(filters: { search?: string; status?: string; page?: number; limit?: number } = {}) {
    const safeLimit = Number.isFinite(filters.limit)
      ? Math.min(Math.max(Math.trunc(filters.limit!), 1), 100)
      : 20;
    const safePage = Number.isFinite(filters.page)
      ? Math.max(Math.trunc(filters.page!), 1)
      : 1;

    let query = this.supabase.client
      .from('coupons')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(1000);

    const search = filters.search?.trim().replace(/[^A-Za-z0-9_-]/g, '');
    if (search) {
      query = query.or(`code.ilike.%${search}%,description.ilike.%${search}%`);
    }

    const [{ data, error }, statsResult] = await Promise.all([
      query,
      this.supabase.client
        .from('coupons')
        .select('status, expires_at, used_count, usage_limit')
        .limit(5000),
    ]);

    if (error) this.fail('list coupons', error);
    if (statsResult.error) this.fail('load coupon stats', statsResult.error);

    const status = (filters.status || 'all').toLowerCase();
    let rows = (data ?? []).map((row: any) => this.shape(row));
    if (['active', 'disabled', 'expired'].includes(status)) {
      rows = rows.filter((row) => row.effective_status === status);
    }

    const total = rows.length;
    const paged = rows.slice((safePage - 1) * safeLimit, (safePage - 1) * safeLimit + safeLimit);

    const allStats = statsResult.data ?? [];
    const now = Date.now();
    const stats = {
      total: allStats.length,
      active: allStats.filter(
        (row: any) =>
          row.status === 'active' && (!row.expires_at || new Date(row.expires_at).getTime() >= now),
      ).length,
      disabled: allStats.filter((row: any) => row.status === 'disabled').length,
      expired: allStats.filter(
        (row: any) =>
          row.status === 'active' && row.expires_at && new Date(row.expires_at).getTime() < now,
      ).length,
      used: allStats.reduce((sum, row: any) => sum + (Number(row.used_count) || 0), 0),
      cap: allStats.reduce((sum, row: any) => sum + (Number(row.usage_limit) || 0), 0),
    };

    return {
      data: paged,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: total ? Math.ceil(total / safeLimit) : 0,
      },
      stats,
    };
  }

  private normalizeCode(code?: string) {
    if (code === undefined) return undefined;
    const normalized = code.trim().toUpperCase();
    if (!/^[A-Z0-9_-]{3,24}$/.test(normalized)) {
      throw new BadRequestException(
        'Coupon code must be 3-24 characters: letters, numbers, dash or underscore',
      );
    }
    return normalized;
  }

  private assertValue(type: string, value: number) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new BadRequestException('Coupon value must be greater than 0');
    }
    if (type === 'percentage' && value > 100) {
      throw new BadRequestException('Percentage discount cannot exceed 100%');
    }
  }

  async create(dto: CouponInput, actorId: string) {
    const code = this.normalizeCode(dto.code);
    if (!code) throw new BadRequestException('Coupon code is required');
    const type = dto.type ?? 'percentage';
    const value = Number(dto.value);
    this.assertValue(type, value);

    const { data, error } = await this.supabase.client
      .from('coupons')
      .insert({
        code,
        description: dto.description?.trim() || null,
        type,
        value,
        min_order: Number(dto.minOrder ?? 0) || 0,
        max_discount: dto.maxDiscount === undefined || dto.maxDiscount === null ? null : Number(dto.maxDiscount),
        usage_limit: Math.max(0, Math.trunc(Number(dto.usageLimit ?? 0) || 0)),
        used_count: 0,
        status: dto.status ?? 'active',
        expires_at: dto.expiresAt || null,
        created_by: actorId,
      })
      .select()
      .single();

    if (error) this.fail('create', error);
    return this.shape(data);
  }

  async update(id: string, dto: CouponInput) {
    const { data: existing, error: fetchError } = await this.supabase.client
      .from('coupons')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (fetchError) this.fail('load', fetchError);
    if (!existing) throw new NotFoundException('Coupon not found');

    const updates: Record<string, unknown> = {};
    if (dto.code !== undefined) updates.code = this.normalizeCode(dto.code);
    if (dto.description !== undefined) updates.description = dto.description?.trim() || null;
    if (dto.type !== undefined) updates.type = dto.type;
    if (dto.value !== undefined) updates.value = Number(dto.value);
    if (dto.minOrder !== undefined) updates.min_order = Number(dto.minOrder) || 0;
    if (dto.maxDiscount !== undefined) {
      updates.max_discount = dto.maxDiscount === null ? null : Number(dto.maxDiscount);
    }
    if (dto.usageLimit !== undefined) {
      updates.usage_limit = Math.max(0, Math.trunc(Number(dto.usageLimit) || 0));
    }
    if (dto.status !== undefined) updates.status = dto.status;
    if (dto.expiresAt !== undefined) updates.expires_at = dto.expiresAt || null;

    const nextType = (updates.type as string) ?? existing.type;
    const nextValue = Number(updates.value ?? existing.value);
    this.assertValue(nextType, nextValue);

    if (Object.keys(updates).length === 0) {
      throw new BadRequestException('No fields provided to update');
    }
    updates.updated_at = new Date().toISOString();

    const { data, error } = await this.supabase.client
      .from('coupons')
      .update(updates)
      .eq('id', id)
      .select()
      .maybeSingle();
    if (error) this.fail('update', error);
    if (!data) throw new NotFoundException('Coupon not found');
    return this.shape(data);
  }

  async remove(id: string) {
    const { data, error } = await this.supabase.client
      .from('coupons')
      .delete()
      .eq('id', id)
      .select('id')
      .maybeSingle();
    if (error) this.fail('delete', error);
    if (!data) throw new NotFoundException('Coupon not found');
    return { deleted: true, id };
  }
}
