import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import { SupabaseService } from '../supabase/supabase.service.js';
import { CreateTicketDto } from './dto/create-ticket.dto.js';
import { ReplyTicketDto, TICKET_STATUSES } from './dto/reply-ticket.dto.js';

/** One row of a ticket's chat thread (`support_messages`). */
export interface SupportMessage {
  id: string;
  ticket_id: string;
  sender_id: string | null;
  sender_role: 'customer' | 'admin';
  body: string;
  created_at: string;
}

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

  /**
   * Append one row to the ticket's chat thread. Best-effort by design: a
   * missing `support_messages` table (migration not applied yet) or a
   * transient error must never break creating/replying to a ticket — reads
   * fall back to the legacy `message`/`admin_reply` columns instead.
   */
  private async appendMessage(
    ticketId: string,
    senderId: string | null,
    senderRole: 'customer' | 'admin',
    body: string,
  ): Promise<SupportMessage | null> {
    const { data, error } = await this.supabase.client
      .from('support_messages')
      .insert({
        ticket_id: ticketId,
        sender_id: senderId,
        sender_role: senderRole,
        body,
      })
      .select()
      .single();

    if (error) {
      this.logger.warn(
        `Append support message failed for ticket ${ticketId}: ${error.message}`,
      );
      return null;
    }
    return data as SupportMessage;
  }

  /**
   * Thread for a ticket built from the pre-chat columns. Used when the
   * `support_messages` table is missing or a ticket predates it, so old
   * tickets still read as a conversation instead of showing nothing.
   */
  private legacyThread(ticket: Record<string, any>): SupportMessage[] {
    const rows: SupportMessage[] = [];
    if (ticket.message) {
      rows.push({
        id: `legacy-c-${ticket.id}`,
        ticket_id: ticket.id,
        sender_id: ticket.user_id ?? null,
        sender_role: 'customer',
        body: String(ticket.message),
        created_at: ticket.created_at,
      });
    }
    if (ticket.admin_reply) {
      rows.push({
        id: `legacy-a-${ticket.id}`,
        ticket_id: ticket.id,
        sender_id: ticket.replied_by ?? null,
        sender_role: 'admin',
        body: String(ticket.admin_reply),
        created_at: ticket.replied_at ?? ticket.updated_at ?? ticket.created_at,
      });
    }
    return rows;
  }

  /** Chat thread rows for a ticket, newest-safe ascending order. */
  private async fetchThread(
    ticketId: string,
    ticket: Record<string, any>,
  ): Promise<SupportMessage[]> {
    const { data, error } = await this.supabase.client
      .from('support_messages')
      .select('*')
      .eq('ticket_id', ticketId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true });

    if (!error && data && data.length > 0) return data as SupportMessage[];
    return this.legacyThread(ticket);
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

    // First message of the chat thread (best-effort — see appendMessage).
    await this.appendMessage(data.id, userId, 'customer', dto.message);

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

  /** Full chat thread for one of the customer's own tickets. */
  async listMessages(userId: string, ticketId: string) {
    const ticket = await this.getMine(userId, ticketId);
    return { data: await this.fetchThread(ticketId, ticket) };
  }

  /**
   * Customer sends the next message on their ticket.
   *
   * This is the fix for "after 1 chat the send button stops working": the
   * old schema only had room for one customer message, so continuing was
   * impossible. A message now appends to `support_messages`, and a resolved
   * or closed ticket reopens automatically so the conversation can resume.
   */
  async sendMessage(userId: string, ticketId: string, body: string) {
    const ticket = await this.getMine(userId, ticketId);
    const wasClosed =
      ticket.status === 'resolved' || ticket.status === 'closed';
    const now = new Date().toISOString();

    const appended = await this.appendMessage(
      ticketId,
      userId,
      'customer',
      body,
    );

    if (!appended) {
      // support_messages not migrated yet: keep the conversation alive in
      // the original message column instead of dead-ending the send button.
      const merged = ticket.message ? `${ticket.message}\n\n${body}` : body;
      const { data, error } = await this.supabase.client
        .from('support_tickets')
        .update({
          message: merged,
          ...(wasClosed ? { status: 'open' } : {}),
          updated_at: now,
        })
        .eq('id', ticketId)
        .eq('user_id', userId)
        .select()
        .maybeSingle();

      if (error) this.fail('Send support message', error);
      if (!data) throw new NotFoundException('Support ticket not found');

      return {
        message: {
          id: randomUUID(),
          ticket_id: ticketId,
          sender_id: userId,
          sender_role: 'customer' as const,
          body,
          created_at: now,
        } satisfies SupportMessage,
        reopened: wasClosed,
        status: data.status,
      };
    }

    let status: string = ticket.status;
    let reopened = false;

    if (wasClosed) {
      const { data, error } = await this.supabase.client
        .from('support_tickets')
        .update({ status: 'open', updated_at: now })
        .eq('id', ticketId)
        .eq('user_id', userId)
        .select('status')
        .maybeSingle();

      if (error) this.fail('Reopen support ticket', error);
      if (data) {
        status = data.status;
        reopened = true;
      }
    } else {
      // Best-effort "recently active" bump; never fails the send.
      await this.supabase.client
        .from('support_tickets')
        .update({ updated_at: now })
        .eq('id', ticketId)
        .eq('user_id', userId);
    }

    return { message: appended, reopened, status };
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

  /** Full chat thread for a ticket (admin view — no ownership filter). */
  async listMessagesAdmin(ticketId: string) {
    const ticket = await this.get(ticketId);
    return { data: await this.fetchThread(ticketId, ticket) };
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

    // Same reply also lands in the chat thread so the customer sees the
    // whole conversation (best-effort — see appendMessage).
    await this.appendMessage(id, adminId, 'admin', dto.reply);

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
