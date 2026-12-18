import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';

import { SupabaseService } from '../supabase/supabase.service.js';

export interface NotificationInput {
  title?: string;
  message?: string;
  type?: 'info' | 'promo' | 'alert' | 'maintenance';
  audience?: 'all' | 'customers' | 'admins';
  channel?: 'in_app' | 'email' | 'push';
  status?: 'draft' | 'scheduled' | 'sent' | 'archived';
  actionUrl?: string | null;
  scheduledAt?: string | null;
}

/**
 * Notifications a signed-in customer may see: already sent, in-app only, and
 * addressed to everyone or specifically to customers. Drafts, scheduled,
 * archived, e-mail/push-only and admin-only broadcasts stay out.
 */
const CUSTOMER_VISIBILITY = {
  status: 'sent',
  channel: 'in_app',
  audiences: ['all', 'customers'],
} as const;

@Injectable()
export class NotificationsService {
  constructor(private readonly supabase: SupabaseService) {}

  private fail(action: string, error: unknown): never {
    const message =
      typeof error === 'object' && error && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    throw new InternalServerErrorException(`Unable to ${action} notification right now (${message})`);
  }

  async list(filters: {
    search?: string;
    status?: string;
    type?: string;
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
      .from('notifications')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(from, to);

    if (filters.status && filters.status !== 'all') {
      query = query.eq('status', filters.status);
    }
    if (filters.type && filters.type !== 'all') {
      query = query.eq('type', filters.type);
    }
    const search = filters.search?.trim().replace(/[^A-Za-z0-9@._ -]/g, '');
    if (search) {
      query = query.or(`title.ilike.%${search}%,message.ilike.%${search}%`);
    }

    const [listResult, allResult] = await Promise.all([
      query,
      this.supabase.client.from('notifications').select('status').limit(5000),
    ]);
    if (listResult.error) this.fail('list', listResult.error);
    if (allResult.error) this.fail('load stats', allResult.error);

    const statuses = (allResult.data ?? []).map((row: any) => row.status);
    return {
      data: listResult.data ?? [],
      pagination: {
        page: safePage,
        limit: safeLimit,
        total: listResult.count ?? 0,
        totalPages: listResult.count ? Math.ceil(listResult.count / safeLimit) : 0,
      },
      stats: {
        total: statuses.length,
        sent: statuses.filter((s: string) => s === 'sent').length,
        draft: statuses.filter((s: string) => s === 'draft').length,
        scheduled: statuses.filter((s: string) => s === 'scheduled').length,
        archived: statuses.filter((s: string) => s === 'archived').length,
      },
    };
  }

  async create(dto: NotificationInput, actorId: string) {
    const status = dto.status ?? 'draft';
    if (status === 'scheduled' && !dto.scheduledAt) {
      throw new BadRequestException('Scheduled notifications need a schedule time');
    }
    const now = new Date().toISOString();
    const { data, error } = await this.supabase.client
      .from('notifications')
      .insert({
        title: dto.title!.trim(),
        message: dto.message!.trim(),
        type: dto.type ?? 'info',
        audience: dto.audience ?? 'all',
        channel: dto.channel ?? 'in_app',
        status,
        action_url: dto.actionUrl?.trim() || null,
        scheduled_at: dto.scheduledAt || null,
        sent_at: status === 'sent' ? now : null,
        created_by: actorId,
      })
      .select()
      .single();
    if (error) this.fail('create', error);
    return data;
  }

  async update(id: string, dto: NotificationInput) {
    const { data: existing, error: fetchError } = await this.supabase.client
      .from('notifications')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (fetchError) this.fail('load', fetchError);
    if (!existing) throw new NotFoundException('Notification not found');

    const updates: Record<string, unknown> = {};
    if (dto.title !== undefined) updates.title = dto.title.trim();
    if (dto.message !== undefined) updates.message = dto.message.trim();
    if (dto.type !== undefined) updates.type = dto.type;
    if (dto.audience !== undefined) updates.audience = dto.audience;
    if (dto.channel !== undefined) updates.channel = dto.channel;
    if (dto.status !== undefined) updates.status = dto.status;
    if (dto.actionUrl !== undefined) updates.action_url = dto.actionUrl?.trim() || null;
    if (dto.scheduledAt !== undefined) updates.scheduled_at = dto.scheduledAt || null;

    if (updates.status === 'scheduled' && !(updates.scheduled_at ?? existing.scheduled_at)) {
      throw new BadRequestException('Scheduled notifications need a schedule time');
    }
    if (updates.status === 'sent' && existing.status !== 'sent') {
      updates.sent_at = new Date().toISOString();
    }
    if (Object.keys(updates).length === 0) {
      throw new BadRequestException('No fields provided to update');
    }
    updates.updated_at = new Date().toISOString();

    const { data, error } = await this.supabase.client
      .from('notifications')
      .update(updates)
      .eq('id', id)
      .select()
      .maybeSingle();
    if (error) this.fail('update', error);
    if (!data) throw new NotFoundException('Notification not found');
    return data;
  }

  async send(id: string) {
    const { data, error } = await this.supabase.client
      .from('notifications')
      .update({ status: 'sent', sent_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .maybeSingle();
    if (error) this.fail('send', error);
    if (!data) throw new NotFoundException('Notification not found');
    return data;
  }

  async remove(id: string) {
    const { data, error } = await this.supabase.client
      .from('notifications')
      .delete()
      .eq('id', id)
      .select('id')
      .maybeSingle();
    if (error) this.fail('delete', error);
    if (!data) throw new NotFoundException('Notification not found');
    return { deleted: true, id };
  }

  /**
   * Broadcasts a customer may actually see: already sent, in-app only, and
   * addressed to everyone or specifically to customers. Drafts, scheduled,
   * archived, e-mail/push-only and admin-only broadcasts stay out.
   */
  private customerQuery(columns: string) {
    return this.supabase.client
      .from('notifications')
      .select(columns)
      .eq('status', 'sent')
      .eq('channel', 'in_app')
      .in('audience', CUSTOMER_VISIBILITY.audiences);
  }

  private async readIds(userId: string): Promise<Set<string>> {
    const { data, error } = await this.supabase.client
      .from('notification_reads')
      .select('notification_id')
      .eq('user_id', userId);
    if (error) this.fail('load read receipts', error);
    return new Set((data ?? []).map((row: { notification_id: string }) => row.notification_id));
  }

  /** Paginated in-app inbox for the signed-in customer, with read flags. */
  async listForCustomer(userId: string, page = 1, limit = 20) {
    const safeLimit = Math.min(Math.max(Math.trunc(limit) || 1, 1), 100);
    const safePage = Math.max(Math.trunc(page) || 1, 1);

    const [listResult, countResult] = await Promise.all([
      this.customerQuery('*')
        .order('sent_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
        .range((safePage - 1) * safeLimit, safePage * safeLimit - 1),
      this.supabase.client
        .from('notifications')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'sent')
        .eq('channel', 'in_app')
        .in('audience', CUSTOMER_VISIBILITY.audiences),
    ]);
    if (listResult.error) this.fail('list', listResult.error);
    if (countResult.error) this.fail('count', countResult.error);

    const read = await this.readIds(userId);
    const data = (listResult.data ?? []).map((row: any) => ({
      ...row,
      is_read: read.has(row.id),
    }));

    const total = countResult.count ?? 0;
    return {
      data,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: total ? Math.ceil(total / safeLimit) : 0,
      },
      unread_count: await this.unreadCountFor(userId),
    };
  }

  /** How many visible broadcasts this user has not opened yet. */
  async unreadCountFor(userId: string) {
    const [visible, read] = await Promise.all([
      this.customerQuery('*'),
      this.readIds(userId),
    ]);
    if (visible.error) this.fail('count unread', visible.error);
    return (visible.data ?? []).filter((row: any) => !read.has(row.id)).length;
  }

  /** Mark one broadcast as read for this user (idempotent). */
  async markRead(userId: string, notificationId: string) {
    const { data: exists, error: lookupError } = await this.supabase.client
      .from('notifications')
      .select('id')
      .eq('id', notificationId)
      .eq('status', 'sent')
      .eq('channel', 'in_app')
      .in('audience', CUSTOMER_VISIBILITY.audiences)
      .maybeSingle();
    if (lookupError) this.fail('load notification', lookupError);
    if (!exists) throw new NotFoundException('Notification not found');

    const { error } = await this.supabase.client.from('notification_reads').upsert(
      { user_id: userId, notification_id: notificationId, read_at: new Date().toISOString() },
      { onConflict: 'user_id,notification_id', ignoreDuplicates: true },
    );
    if (error) this.fail('mark read', error);
    return { ok: true, id: notificationId, unread_count: await this.unreadCountFor(userId) };
  }

  /** Mark every visible broadcast as read for this user. */
  async markAllRead(userId: string) {
    const visible = await this.customerQuery('*');
    if (visible.error) this.fail('load notifications', visible.error);
    const ids = (visible.data ?? []).map((row: any) => row.id as string);
    if (ids.length === 0) return { ok: true, marked: 0, unread_count: 0 };

    const now = new Date().toISOString();
    const rows = ids.map((notification_id) => ({
      user_id: userId,
      notification_id,
      read_at: now,
    }));
    const { error } = await this.supabase.client.from('notification_reads').upsert(rows, {
      onConflict: 'user_id,notification_id',
      ignoreDuplicates: true,
    });
    if (error) this.fail('mark all read', error);
    return { ok: true, marked: ids.length, unread_count: 0 };
  }
}
