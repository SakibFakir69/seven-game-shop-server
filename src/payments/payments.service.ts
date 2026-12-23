import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';

import { SupabaseService } from '../supabase/supabase.service.js';
import { normalizeTrxId, ORDER_STATUSES } from '../orders/orders.service.js';
import { CreatePaymentAccountDto } from './dto/create-payment-account.dto.js';
import { UpdatePaymentAccountDto } from './dto/update-payment-account.dto.js';
import { PaymentAccountOrderItemDto } from './dto/reorder-payment-accounts.dto.js';

export interface PaymentAccountFilters {
  method?: string;
  isActive?: boolean;
}

export interface TransactionFilters {
  status?: string;
  search?: string;
  paymentMethod?: string;
  page?: number;
  limit?: number;
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(private readonly supabase: SupabaseService) {}

  private fail(action: string, error: unknown): never {
    const message =
      typeof error === 'object' && error && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    this.logger.error(`${action} failed: ${message}`);
    throw new InternalServerErrorException(
      'Unable to process payment right now',
    );
  }

  private handleWriteError(action: string, error: any): never {
    if (error?.code === '23505') {
      throw new BadRequestException('This payment account already exists');
    }
    this.fail(action, error);
  }

  private mapCreate(dto: CreatePaymentAccountDto) {
    return {
      method: dto.method,
      account_number: dto.accountNumber,
      account_name: dto.accountName ?? null,
      account_type: dto.accountType ?? 'personal',
      instructions: dto.instructions ?? null,
      ...(dto.isActive !== undefined ? { is_active: dto.isActive } : {}),
      ...(dto.displayOrder !== undefined
        ? { display_order: dto.displayOrder }
        : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Receiving accounts (bKash / Nagad / Bank)
  // ---------------------------------------------------------------------------

  async create(dto: CreatePaymentAccountDto) {
    const { data, error } = await this.supabase.client
      .from('payment_accounts')
      .insert(this.mapCreate(dto))
      .select()
      .single();

    if (error) this.handleWriteError('Create payment account', error);
    return data;
  }

  async findAll(filters: PaymentAccountFilters = {}) {
    let query = this.supabase.client
      .from('payment_accounts')
      .select('*')
      .order('display_order', { ascending: true })
      .order('created_at', { ascending: true });

    if (
      filters.method &&
      ['bkash', 'nagad', 'bank'].includes(filters.method)
    ) {
      query = query.eq('method', filters.method);
    }
    if (filters.isActive !== undefined) {
      query = query.eq('is_active', filters.isActive);
    }

    const { data, error } = await query;
    if (error) this.fail('List payment accounts', error);
    return data;
  }

  /** Public: active receiving accounts only. */
  async listActive() {
    const { data, error } = await this.supabase.client
      .from('payment_accounts')
      .select(
        'id, method, account_number, account_name, account_type, instructions, display_order',
      )
      .eq('is_active', true)
      .order('display_order', { ascending: true })
      .order('created_at', { ascending: true });

    if (error) this.fail('List payment accounts', error);
    return data;
  }

  async findOne(id: string) {
    const { data, error } = await this.supabase.client
      .from('payment_accounts')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error) this.fail('Fetch payment account', error);
    if (!data) throw new NotFoundException('Payment account not found');
    return data;
  }

  async update(id: string, dto: UpdatePaymentAccountDto) {
    const updateData: Record<string, unknown> = {};

    if (dto.method !== undefined) updateData.method = dto.method;
    if (dto.accountNumber !== undefined) {
      updateData.account_number = dto.accountNumber;
    }
    if (dto.accountName !== undefined) {
      updateData.account_name = dto.accountName;
    }
    if (dto.accountType !== undefined) {
      updateData.account_type = dto.accountType;
    }
    if (dto.instructions !== undefined) {
      updateData.instructions = dto.instructions;
    }
    if (dto.isActive !== undefined) updateData.is_active = dto.isActive;
    if (dto.displayOrder !== undefined) {
      updateData.display_order = dto.displayOrder;
    }

    if (Object.keys(updateData).length === 0) {
      throw new BadRequestException('No fields provided to update');
    }

    updateData.updated_at = new Date().toISOString();

    const { data, error } = await this.supabase.client
      .from('payment_accounts')
      .update(updateData)
      .eq('id', id)
      .select()
      .maybeSingle();

    if (error) this.handleWriteError('Update payment account', error);
    if (!data) throw new NotFoundException('Payment account not found');
    return data;
  }

  async setActive(id: string, isActive: boolean) {
    const { data, error } = await this.supabase.client
      .from('payment_accounts')
      .update({ is_active: isActive, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .maybeSingle();

    if (error) this.fail('Update payment account status', error);
    if (!data) throw new NotFoundException('Payment account not found');
    return data;
  }

  async reorder(items: PaymentAccountOrderItemDto[]) {
    for (const item of items) {
      const { error } = await this.supabase.client
        .from('payment_accounts')
        .update({
          display_order: item.displayOrder,
          updated_at: new Date().toISOString(),
        })
        .eq('id', item.id);

      if (error) this.fail('Reorder payment accounts', error);
    }
    return { updated: items.length };
  }

  async remove(id: string) {
    const { data, error } = await this.supabase.client
      .from('payment_accounts')
      .delete()
      .eq('id', id)
      .select('id')
      .maybeSingle();

    if (error) this.fail('Delete payment account', error);
    if (!data) throw new NotFoundException('Payment account not found');
    return { message: 'Payment account deleted successfully' };
  }

  // ---------------------------------------------------------------------------
  // Transaction verification
  // ---------------------------------------------------------------------------

  /** Check whether a trxId exists, and which order it belongs to. */
  async checkTrx(trxId: string) {
    // Compare letters and digits only, so "ABC123." matches "ABC123".
    const normalized = normalizeTrxId(trxId);
    if (!normalized) {
      throw new BadRequestException('trxId is required');
    }
    if (normalized.length > 100 || !/^[A-Za-z0-9._-]+$/.test(normalized)) {
      throw new BadRequestException('Invalid trxId format');
    }

    const { data, error } = await this.supabase.client
      .from('orders')
      .select(
        'id, order_number, status, product_name, player_id, amount, currency, payment_method, payment_id, sender_number, created_at',
      )
      // Also finds older IDs saved with stray punctuation around them.
      .ilike('payment_id', `%${normalized}%`)
      .limit(20);

    if (error) this.fail('Check transaction', error);

    // ilike treats `_` and `%` as wildcards; keep only an exact
    // case-insensitive match to the trxId that the admin typed.
    const order =
      (data ?? []).find(
        (row) =>
          typeof row.payment_id === 'string' &&
          normalizeTrxId(row.payment_id) === normalized,
      ) ?? null;

    return {
      used: !!order,
      order,
    };
  }

  /** Report of any duplicate trxIds (the DB unique index should prevent them). */
  async findDuplicateTransactions() {
    const { data, error } = await this.supabase.client
      .from('orders')
      .select('id, order_number, payment_id, status, amount, created_at')
      .not('payment_id', 'is', null)
      .order('created_at', { ascending: false })
      .limit(5000);

    if (error) this.fail('List transactions', error);

    const groups = new Map<string, any[]>();
    for (const row of data ?? []) {
      const key =
        typeof row.payment_id === 'string' ? normalizeTrxId(row.payment_id) : '';
      if (!key) continue;
      const list = groups.get(key) ?? [];
      list.push(row);
      groups.set(key, list);
    }

    const duplicates = [...groups.entries()]
      .filter(([, rows]) => rows.length > 1)
      .map(([trxId, rows]) => ({ trxId, count: rows.length, orders: rows }));

    return { count: duplicates.length, duplicates };
  }

  /** Payment transactions list with status/search/method filters. */
  async listTransactions(filters: TransactionFilters = {}) {
    const normalizedStatus = (filters.status || 'all').toLowerCase();
    if (
      normalizedStatus !== 'all' &&
      !ORDER_STATUSES.includes(normalizedStatus as any)
    ) {
      throw new BadRequestException('Invalid payment status filter');
    }

    const safeLimit = Number.isFinite(filters.limit)
      ? Math.min(Math.max(Math.trunc(filters.limit!), 1), 100)
      : 20;
    const safePage = Number.isFinite(filters.page)
      ? Math.max(Math.trunc(filters.page!), 1)
      : 1;
    const from = (safePage - 1) * safeLimit;
    const to = from + safeLimit - 1;

    let query = this.supabase.client
      .from('orders')
      .select(
        'id, order_number, status, product_name, player_id, amount, currency, payment_method, payment_id, sender_number, created_at, updated_at',
        { count: 'exact' },
      )
      .not('payment_id', 'is', null)
      .order('created_at', { ascending: false })
      .range(from, to);

    if (normalizedStatus !== 'all') {
      query = query.eq('status', normalizedStatus);
    }

    if (
      filters.paymentMethod &&
      ['bkash', 'nagad', 'bank'].includes(filters.paymentMethod)
    ) {
      query = query.eq('payment_method', filters.paymentMethod);
    }

    const search = filters.search?.trim().replace(/[^A-Za-z0-9._-]/g, '');
    if (search) {
      const terms = [
        `order_number.ilike.%${search}%`,
        `payment_id.ilike.%${search}%`,
        `sender_number.ilike.%${search}%`,
      ];
      if (/^[0-9a-f-]{36}$/i.test(search)) terms.push(`id.eq.${search}`);
      query = query.or(terms.join(','));
    }

    const { data, error, count } = await query;
    if (error) this.fail('List transactions', error);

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
}
