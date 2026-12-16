import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';

import { SupabaseService } from '../supabase/supabase.service.js';
import { CreateTicketDto } from './dto/create-ticket.dto.js';
import { ReplyTicketDto, TICKET_STATUSES } from './dto/reply-ticket.dto.js';

export interface SupportListFilters {
  status?: string;
  search?: string;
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
export class SupportService {
  private readonly logger = new Logger(SupportService.name);

  constructor(private readonly supabase: SupabaseService) {}

  private fail(action: string, error: unknown): never {
    const message =
      typeof error === 'object' && error && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    this.logger.error(`${action} failed: ${message}`);
    throw new InternalServerErrorException(
      'Unable to process support request right now',
    );
  }

  async create(userId: string, dto: CreateTicketDto) {
    if (dto.orderId) {
      const { data: order, error } = await this.supabase.client
        .from('orders')
        .select('id, user_id')
        .eq('id', dto.orderId)
        .maybeSingle();

      if (error) this.fail('Verify ticket order', error);
      if (!order || order.user_id !== userId) {
        throw new BadRequestException('Order not found');
      }
    }

    const { data, error } = await this.supabase.client
      .from('support_tickets')
      .insert({
        user_id: userId,
        order_id: dto.orderId ?? null,
        subject: dto.subject,
        message: dto.message,
        status: 'open',
      })
      .select()
      .single();

    if (error) this.fail('Create support ticket', error);
    return data;
  }

  async listMine(
    userId: string,
    filters: { status?: string; page?: number; limit?: number } = {},
  ) {
    const status = (filters.status || 'all').toLowerCase();
    if (
      status !== 'all' &&
      !TICKET_STATUSES.includes(status as (typeof TICKET_STATUSES)[number])
    ) {
      throw new BadRequestException('Invalid ticket status filter');
    }

    const { safePage, safeLimit, from, to } = paginate(
      filters.page,
      filters.limit,
    );

    let query = this.supabase.client
      .from('support_tickets')
      .select('*', { count: 'exact' })
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .range(from, to);

    if (status !== 'all') query = query.eq('status', status);

    const { data, error, count } = await query;
    if (error) this.fail('List support tickets', error);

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

  async getMine(userId: string, id: string) {
    const { data, error } = await this.supabase.client
      .from('support_tickets')
      .select('*')
      .eq('id', id)
      .eq('user_id', userId)
      .maybeSingle();

    if (error) this.fail('Fetch support ticket', error);
    if (!data) throw new NotFoundException('Support ticket not found');
    return data;
  }

  // ---------------------------------------------------------------------------
  // Admin
  // ---------------------------------------------------------------------------

  async list(filters: SupportListFilters = {}) {
    const status = (filters.status || 'all').toLowerCase();
    if (
      status !== 'all' &&
      !TICKET_STATUSES.includes(status as (typeof TICKET_STATUSES)[number])
    ) {
      throw new BadRequestException('Invalid ticket status filter');
    }

    const { safePage, safeLimit, from, to } = paginate(
      filters.page,
      filters.limit,
    );

    let query = this.supabase.client
      .from('support_tickets')
      .select(
        '*, users!support_tickets_user_id_fkey(id, email, name), orders!support_tickets_order_id_fkey(id, order_number, status, amount)',
        { count: 'exact' },
      )
      .order('created_at', { ascending: false })
      .range(from, to);

    if (status !== 'all') query = query.eq('status', status);

    const search = filters.search?.trim().replace(/[^A-Za-z0-9._ -]/g, '');
    if (search) {
      const terms = [
        `subject.ilike.%${search}%`,
        `message.ilike.%${search}%`,
      ];
      if (/^[0-9a-f-]{36}$/i.test(search)) {
        terms.push(`id.eq.${search}`, `order_id.eq.${search}`);
      }
      query = query.or(terms.join(','));
    }

    const { data, error, count } = await query;
    if (error) this.fail('List support tickets', error);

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

  async get(id: string) {
    const { data, error } = await this.supabase.client
      .from('support_tickets')
      .select(
        '*, users!support_tickets_user_id_fkey(id, email, name), orders!support_tickets_order_id_fkey(id, order_number, status, amount, product_name, player_id)',
      )
      .eq('id', id)
      .maybeSingle();

    if (error) this.fail('Fetch support ticket', error);
    if (!data) throw new NotFoundException('Support ticket not found');
    return data;
  }

  async reply(id: string, adminId: string, dto: ReplyTicketDto) {
    await this.get(id);

    const { data, error } = await this.supabase.client
      .from('support_tickets')
      .update({
        admin_reply: dto.reply,
        replied_by: adminId,
        replied_at: new Date().toISOString(),
        status: dto.status ?? 'resolved',
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select()
      .maybeSingle();

    if (error) this.fail('Reply to support ticket', error);
    if (!data) throw new NotFoundException('Support ticket not found');
    return data;
  }

  async setStatus(id: string, status: string) {
    const { data, error } = await this.supabase.client
      .from('support_tickets')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .maybeSingle();

    if (error) this.fail('Update support ticket status', error);
    if (!data) throw new NotFoundException('Support ticket not found');
    return data;
  }
}
