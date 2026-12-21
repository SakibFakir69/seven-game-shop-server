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
import { randomUUID } from 'node:crypto';

import { NotificationsService } from '../notifications/notifications.service.js';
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

const MAX_MESSAGES_PER_MINUTE = 10;
const MAX_OPEN_TICKETS = 5;
const THREAD_LIMIT = 500;

function tooMany(message: string): never {
  throw new HttpException(message, HttpStatus.TOO_MANY_REQUESTS);
}

/** Customers see that support replied, not which admin account did. */
function forCustomer(ticket: Record<string, any>): Record<string, any> {
  const { replied_by: _repliedBy, admin_unread: _adminUnread, ...rest } = ticket;
  return rest;
}

function threadForCustomer(messages: SupportMessage[]): SupportMessage[] {
  return messages.map((message) =>
    message.sender_role === 'admin' ? { ...message, sender_id: null } : message,
  );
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

  constructor(
    private readonly supabase: SupabaseService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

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
   * Append one row to the ticket's chat thread. Returns null only when the
   * `support_messages` table is missing, where the legacy ticket columns still
   * work. Any other error is reported, so a message is never silently lost.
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
      const missingTable =
        ['42P01', 'PGRST205'].includes(error.code) ||
        /does not exist|schema cache/i.test(error.message);
      if (!missingTable) this.fail('Save support message', error);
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

  /** Newest messages in ascending order; `after` returns only later ones. */
  private async fetchThread(
    ticketId: string,
    ticket: Record<string, any>,
    after?: string,
  ): Promise<SupportMessage[]> {
    let query = this.supabase.client
      .from('support_messages')
      .select('*')
      .eq('ticket_id', ticketId);
    if (after) query = query.gt('created_at', after);
    const { data, error } = await query
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(THREAD_LIMIT);

    if (after) {
      if (error) this.fail('Fetch new support messages', error);
      return this.sortThread((data ?? []) as SupportMessage[]);
    }
    if (!error && data && data.length > 0) {
      return this.sortThread(data as SupportMessage[]);
    }
    return this.legacyThread(ticket);
  }

  private sortThread(messages: SupportMessage[]): SupportMessage[] {
    return [...messages].sort(
      (a, b) =>
        a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
    );
  }

  /** Cleared before the thread is read, so a message landing now stays unread. */
  private async clearUnread(
    ticketId: string,
    column: 'customer_unread' | 'admin_unread',
  ) {
    const { error } = await this.supabase.client
      .from('support_tickets')
      .update({ [column]: false })
      .eq('id', ticketId)
      .eq(column, true);
    if (error) {
      this.logger.warn(`Clear ${column} failed for ${ticketId}: ${error.message}`);
    }
  }

  private async assertCanSend(userId: string) {
    const { count } = await this.supabase.client
      .from('support_messages')
      .select('id', { count: 'exact', head: true })
      .eq('sender_id', userId)
      .eq('sender_role', 'customer')
      .gte('created_at', new Date(Date.now() - 60_000).toISOString());
    if ((count ?? 0) >= MAX_MESSAGES_PER_MINUTE) {
      tooMany('You are sending messages too fast. Please wait a minute.');
    }
  }

  async unreadForCustomer(userId: string): Promise<number> {
    const { count, error } = await this.supabase.client
      .from('support_tickets')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('customer_unread', true);
    if (error) this.fail('Count unread tickets', error);
    return count ?? 0;
  }

  async unreadForAdmin(): Promise<number> {
    const { count, error } = await this.supabase.client
      .from('support_tickets')
      .select('id', { count: 'exact', head: true })
      .eq('admin_unread', true);
    if (error) this.fail('Count unread tickets', error);
    return count ?? 0;
  }

  async create(userId: string, dto: CreateTicketDto) {
    const { count: openTickets } = await this.supabase.client
      .from('support_tickets')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .in('status', ['open', 'in_progress']);
    if ((openTickets ?? 0) >= MAX_OPEN_TICKETS) {
      tooMany('You already have several open tickets. Please continue in one of them.');
    }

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

    // The text is already on the ticket itself, so the ticket still counts as
    // created if copying it into the thread fails.
    try {
      await this.appendMessage(data.id, userId, 'customer', dto.message);
    } catch {
      this.logger.warn(`First chat message missing for ticket ${data.id}`);
    }

    return forCustomer(data);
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
      .order('last_message_at', { ascending: false })
      .range(from, to);

    if (status !== 'all') query = query.eq('status', status);

    const { data, error, count } = await query;
    if (error) this.fail('List support tickets', error);

    return {
      data: (data ?? []).map(forCustomer),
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
    return forCustomer(data);
  }

  /** Full chat thread for one of the customer's own tickets. */
  async listMessages(userId: string, ticketId: string, after?: string) {
    const ticket = await this.getMine(userId, ticketId);
    if (ticket.customer_unread) {
      await this.clearUnread(ticketId, 'customer_unread');
    }
    return {
      data: threadForCustomer(await this.fetchThread(ticketId, ticket, after)),
      status: ticket.status as string,
    };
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
    await this.assertCanSend(userId);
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

    const { data: updated, error } = await this.supabase.client
      .from('support_tickets')
      .update({
        ...(wasClosed ? { status: 'open' } : {}),
        admin_unread: true,
        last_message_at: now,
        updated_at: now,
      })
      .eq('id', ticketId)
      .eq('user_id', userId)
      .select('status')
      .maybeSingle();
    // The message is saved; failing here would make the customer send it twice.
    if (error) {
      this.logger.warn(`Update ticket ${ticketId} failed: ${error.message}`);
    }
    const status: string = updated?.status ?? ticket.status;
    const reopened = wasClosed && Boolean(updated);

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
      .order('last_message_at', { ascending: false })
      .range(from, to);

    if (status !== 'all') query = query.eq('status', status);

    const search = filters.search?.trim().replace(/[^\p{L}\p{M}\p{N}._ -]/gu, '');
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
  async listMessagesAdmin(ticketId: string, after?: string) {
    const ticket = await this.get(ticketId);
    if (ticket.admin_unread) await this.clearUnread(ticketId, 'admin_unread');
    return {
      data: await this.fetchThread(ticketId, ticket, after),
      status: ticket.status as string,
    };
  }

  async reply(id: string, adminId: string, dto: ReplyTicketDto) {
    const ticket = await this.get(id);
    // Save the message first: if this fails the admin sees an error and can
    // resend, instead of the reply being missing from the chat.
    await this.appendMessage(id, adminId, 'admin', dto.reply);
    const now = new Date().toISOString();

    const { data, error } = await this.supabase.client
      .from('support_tickets')
      .update({
        admin_reply: dto.reply,
        replied_by: adminId,
        replied_at: now,
        // Replying continues the chat; closing it is a separate decision.
        status: dto.status ?? 'in_progress',
        customer_unread: true,
        admin_unread: false,
        last_message_at: now,
        updated_at: now,
      })
      .eq('id', id)
      .select()
      .maybeSingle();

    if (error) this.fail('Reply to support ticket', error);
    if (!data) throw new NotFoundException('Support ticket not found');

    // One notification until the customer opens the chat, not one per message.
    if (!ticket.customer_unread) {
      await this.notifications?.notifyUser(ticket.user_id, {
        title: 'New reply from support',
        message: `Support replied to "${ticket.subject}".`,
        ticketId: id,
      });
    }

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
