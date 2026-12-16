import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';

import { SupabaseService } from '../supabase/supabase.service.js';
import { CUSTOMER_STATUSES } from './dto/update-customer-status.dto.js';

export interface CustomerListFilters {
  search?: string;
  status?: string;
  includeDeleted?: boolean;
  page?: number;
  limit?: number;
}

function paginate(page: number | undefined, limit: number | undefined) {
  const safeLimit = Number.isFinite(limit)
    ? Math.min(Math.max(Math.trunc(limit!), 1), 100)
    : 20;
  const safePage = Number.isFinite(page)
    ? Math.max(Math.trunc(page!), 1)
    : 1;
  return {
    safePage,
    safeLimit,
    from: (safePage - 1) * safeLimit,
    to: (safePage - 1) * safeLimit + safeLimit - 1,
  };
}

@Injectable()
export class CustomersService {
  private readonly logger = new Logger(CustomersService.name);

  constructor(private readonly supabase: SupabaseService) {}

  private fail(action: string, error: unknown): never {
    const message =
      typeof error === 'object' && error && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    this.logger.error(`${action} failed: ${message}`);
    throw new InternalServerErrorException(
      'Unable to process customer right now',
    );
  }

  private async findCustomer(id: string) {
    const { data, error } = await this.supabase.client
      .from('users')
      .select('*')
      .eq('id', id)
      .eq('role', 'customer')
      .maybeSingle();

    if (error) this.fail('Fetch customer', error);
    if (!data) throw new NotFoundException('Customer not found');
    return data;
  }

  async list(filters: CustomerListFilters = {}) {
    const status = (filters.status || 'all').toLowerCase();
    if (
      status !== 'all' &&
      !CUSTOMER_STATUSES.includes(status as (typeof CUSTOMER_STATUSES)[number])
    ) {
      throw new BadRequestException('Invalid customer status filter');
    }

    const { safePage, safeLimit, from, to } = paginate(
      filters.page,
      filters.limit,
    );

    let query = this.supabase.client
      .from('users')
      .select(
        'id, email, name, avatar_url, role, status, is_deleted, created_at, updated_at',
        { count: 'exact' },
      )
      .eq('role', 'customer')
      .order('created_at', { ascending: false })
      .range(from, to);

    if (!filters.includeDeleted) query = query.eq('is_deleted', false);
    if (status !== 'all') query = query.eq('status', status);

    const search = filters.search?.trim().replace(/[^A-Za-z0-9@._ -]/g, '');
    if (search) {
      const terms = [
        `email.ilike.%${search}%`,
        `name.ilike.%${search}%`,
        `google_id.ilike.%${search}%`,
      ];
      if (/^[0-9a-f-]{36}$/i.test(search)) terms.push(`id.eq.${search}`);
      query = query.or(terms.join(','));
    }

    const { data, error, count } = await query;
    if (error) this.fail('List customers', error);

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

  async getOne(id: string) {
    const customer = await this.findCustomer(id);

    const [ordersCount, deliveredResult, supportCount] = await Promise.all([
      this.supabase.client
        .from('orders')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', id),
      this.supabase.client
        .from('orders')
        .select('amount')
        .eq('user_id', id)
        .eq('status', 'delivered')
        .limit(5000),
      this.supabase.client
        .from('support_tickets')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', id),
    ]);

    if (ordersCount.error) this.fail('Count customer orders', ordersCount.error);
    if (deliveredResult.error) {
      this.fail('Sum customer orders', deliveredResult.error);
    }
    if (supportCount.error) {
      this.fail('Count customer tickets', supportCount.error);
    }

    const deliveredOrders = deliveredResult.data ?? [];
    const totalSpent = deliveredOrders.reduce(
      (sum, row) => sum + Number(row.amount ?? 0),
      0,
    );

    return {
      customer,
      stats: {
        totalOrders: ordersCount.count ?? 0,
        deliveredOrders: deliveredOrders.length,
        totalSpent,
        supportTickets: supportCount.count ?? 0,
      },
    };
  }

  async listOrders(id: string, page?: number, limit?: number) {
    await this.findCustomer(id);
    const { safePage, safeLimit, from, to } = paginate(page, limit);

    const { data, error, count } = await this.supabase.client
      .from('orders')
      .select('*', { count: 'exact' })
      .eq('user_id', id)
      .order('created_at', { ascending: false })
      .range(from, to);

    if (error) this.fail('List customer orders', error);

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

  async listSupport(id: string, page?: number, limit?: number) {
    await this.findCustomer(id);
    const { safePage, safeLimit, from, to } = paginate(page, limit);

    const { data, error, count } = await this.supabase.client
      .from('support_tickets')
      .select('*', { count: 'exact' })
      .eq('user_id', id)
      .order('created_at', { ascending: false })
      .range(from, to);

    if (error) this.fail('List customer support history', error);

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

  async setStatus(id: string, status: string) {
    await this.findCustomer(id);

    const { data, error } = await this.supabase.client
      .from('users')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('role', 'customer')
      .select(
        'id, email, name, role, status, is_deleted, created_at, updated_at',
      )
      .maybeSingle();

    if (error) this.fail('Update customer status', error);
    if (!data) throw new NotFoundException('Customer not found');
    return data;
  }
}
