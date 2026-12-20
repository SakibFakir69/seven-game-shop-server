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

const ALL_TYPES = ['info', 'promo', 'alert', 'maintenance'] as const;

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
   * Notification categories this customer still wants (from
   * `user_settings.preferences.notify`). A missing row/table or unreadable
   * preferences means "everything on" — filtering is an enhancement, never a
   * reason to hide the inbox.
   */
  private async allowedTypes(userId: string): Promise<string[]> {
    const { data, error } = await this.supabase.client
      .from('user_settings')
      .select('preferences')
      .eq('user_id', userId)
      .maybeSingle();

    if (error) return [...ALL_TYPES];

    const notify = ((data?.preferences ?? {}) as {
      notify?: Record<string, unknown>;
    }).notify;
    const allowed = new Set<string>(ALL_TYPES);

    if (notify?.orderUpdates === false) {
      allowed.delete('info');
      allowed.delete('alert');
    }
    if (notify?.promotions === false) allowed.delete('promo');
    if (notify?.announcements === false) allowed.delete('maintenance');

    return [...allowed];
  }

  /**
   * Broadcasts a customer may actually see: already sent, in-app only,
   * addressed to everyone or specifically to customers, and in a category
   * they still want. Drafts, scheduled, archived, e-mail/push-only and
   * admin-only broadcasts stay out. `types` comes from `allowedTypes` so one
   * request reads the customer's settings only once.
   */
  private customerQuery(
    columns: string,
    types: string[],
    options?: { count?: 'exact'; head?: boolean },
  ) {
    return this.supabase.client
      .from('notifications')
      .select(columns, options)
      .eq('status', 'sent')
      .eq('channel', 'in_app')
      .in('audience', CUSTOMER_VISIBILITY.audiences)
      .in('type', types);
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
    const types = await this.allowedTypes(userId);

    // Every category muted: an honest empty page instead of a query with an
    // empty `in.()` list (not accepted by PostgREST).
    if (types.length === 0) {
      return {
        data: [],
        pagination: {
          page: safePage,
          limit: safeLimit,
          total: 0,
          totalPages: 0,
        },
        unread_count: 0,
      };
    }

    const [listResult, countResult, unread] = await Promise.all([
      this.customerQuery('*', types)
        .order('sent_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
        .range((safePage - 1) * safeLimit, safePage * safeLimit - 1),
      this.customerQuery('id', types, { count: 'exact', head: true }),
      this.unreadCountFor(userId, types),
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
      unread_count: unread,
    };
  }

  /** How many visible broadcasts this user has not opened yet. */
  async unreadCountFor(userId: string, types?: string[]) {
    const allowed = types ?? (await this.allowedTypes(userId));
    if (allowed.length === 0) return 0;

    const [visible, read] = await Promise.all([
      this.customerQuery('*', allowed),
      this.readIds(userId),
    ]);
    if (visible.error) this.fail('count unread', visible.error);
    return (visible.data ?? []).filter((row: any) => !read.has(row.id)).length;
  }

  /** Mark one broadcast as read for this user (idempotent). */
  async markRead(userId: string, notificationId: string) {
    const types = await this.allowedTypes(userId);
    if (types.length === 0) throw new NotFoundException('Notification not found');

    const { data: exists, error: lookupError } = await this.customerQuery(
      'id',
      types,
    )
      .eq('id', notificationId)
      .maybeSingle();
    if (lookupError) this.fail('load notification', lookupError);
    if (!exists) throw new NotFoundException('Notification not found');

    const { error } = await this.supabase.client.from('notification_reads').upsert(
      { user_id: userId, notification_id: notificationId, read_at: new Date().toISOString() },
      { onConflict: 'user_id,notification_id', ignoreDuplicates: true },
    );
    if (error) this.fail('mark read', error);
    return {
      ok: true,
      id: notificationId,
      unread_count: await this.unreadCountFor(userId, types),
    };
  }

  /** Mark every visible broadcast as read for this user. */
  async markAllRead(userId: string) {
    const types = await this.allowedTypes(userId);
    if (types.length === 0) return { ok: true, marked: 0, unread_count: 0 };

    const visible = await this.customerQuery('*', types);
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
