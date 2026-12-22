import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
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

export interface PersonalNotification {
  title: string;
  message: string;
  type?: 'info' | 'alert';
  orderId?: string | null;
  /** Same-site path the notification opens, e.g. /dashboard/help. */
  actionUrl?: string | null;
}

/** Internal fields (author, owner) are not sent to customers. */
const CUSTOMER_COLUMNS =
  'id, title, message, type, audience, channel, status, action_url, order_id, scheduled_at, sent_at, created_at, updated_at';

/** The badge counts within the newest N, which keeps the lookup bounded. */
const UNREAD_WINDOW = 100;
const RELEASE_INTERVAL_MS = 30_000;

/** Email and push have no provider yet, so they must never show as sent. */
function assertDeliverable(channel: string, status: string): void {
  if (channel !== 'in_app' && ['sent', 'scheduled'].includes(status)) {
    throw new BadRequestException(
      `${channel} notifications are not set up yet. Use the in_app channel.`,
    );
  }
}

const ALL_TYPES = ['info', 'promo', 'alert', 'maintenance'] as const;

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private lastRelease = 0;

  constructor(private readonly supabase: SupabaseService) {}

  /**
   * Tell one customer something about their order or chat. Best-effort: a
   * failed notification must never fail the order action behind it.
   */
  async notifyUser(userId: string, input: PersonalNotification): Promise<void> {
    if (!userId) return;
    try {
      const { error } = await this.supabase.client.from('notifications').insert({
        title: input.title,
        message: input.message,
        type: input.type ?? 'info',
        audience: 'user',
        user_id: userId,
        channel: 'in_app',
        status: 'sent',
        sent_at: new Date().toISOString(),
        order_id: input.orderId ?? null,
        action_url: input.actionUrl ?? null,
      });
      if (error) throw new Error(error.message);
    } catch (error) {
      this.logger.warn(
        `Notification for ${userId} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Publish scheduled notifications when someone reads (no cron needed). */
  private async releaseDue(): Promise<void> {
    if (Date.now() - this.lastRelease < RELEASE_INTERVAL_MS) return;
    this.lastRelease = Date.now();
    const now = new Date().toISOString();
    const { error } = await this.supabase.client
      .from('notifications')
      .update({ status: 'sent', sent_at: now, updated_at: now })
      .eq('status', 'scheduled')
      .eq('channel', 'in_app')
      .lte('scheduled_at', now);
    if (error) {
      this.logger.warn(`Releasing scheduled notifications failed: ${error.message}`);
    }
  }

  private async countBroadcasts(status?: string): Promise<number> {
    let query = this.supabase.client
      .from('notifications')
      .select('id', { count: 'exact', head: true })
      .neq('audience', 'user');
    if (status) query = query.eq('status', status);
    const { count, error } = await query;
    if (error) this.fail('load stats', error);
    return count ?? 0;
  }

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
    await this.releaseDue();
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
      .neq('audience', 'user')
      .order('created_at', { ascending: false })
      .range(from, to);

    if (filters.status && filters.status !== 'all') {
      query = query.eq('status', filters.status);
    }
    if (filters.type && filters.type !== 'all') {
      query = query.eq('type', filters.type);
    }
    const search = filters.search?.trim().replace(/[^\p{L}\p{M}\p{N}@._ -]/gu, '');
    if (search) {
      query = query.or(`title.ilike.%${search}%,message.ilike.%${search}%`);
    }

    const [listResult, total, sent, draft, scheduled, archived] =
      await Promise.all([
        query,
        this.countBroadcasts(),
        this.countBroadcasts('sent'),
        this.countBroadcasts('draft'),
        this.countBroadcasts('scheduled'),
        this.countBroadcasts('archived'),
      ]);
    if (listResult.error) this.fail('list', listResult.error);

    return {
      data: listResult.data ?? [],
      pagination: {
        page: safePage,
        limit: safeLimit,
        total: listResult.count ?? 0,
        totalPages: listResult.count ? Math.ceil(listResult.count / safeLimit) : 0,
      },
      stats: { total, sent, draft, scheduled, archived },
    };
  }

  async create(dto: NotificationInput, actorId: string) {
    const status = dto.status ?? 'draft';
    assertDeliverable(dto.channel ?? 'in_app', status);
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
    if (dto.status !== undefined || dto.channel !== undefined) {
      assertDeliverable(
        dto.channel ?? existing.channel,
        dto.status ?? existing.status,
      );
    }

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
    const { data: existing, error: loadError } = await this.supabase.client
      .from('notifications')
      .select('channel')
      .eq('id', id)
      .maybeSingle();
    if (loadError) this.fail('load', loadError);
    if (!existing) throw new NotFoundException('Notification not found');
    assertDeliverable(existing.channel, 'sent');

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
   * What a customer may see: sent, in-app, in a category they still want, and
   * either a broadcast or addressed to them personally. `userId` comes from
   * the verified JWT.
   */
  private customerQuery(
    userId: string,
    columns: string,
    types: string[],
    options?: { count?: 'exact'; head?: boolean },
  ) {
    return this.supabase.client
      .from('notifications')
      .select(columns, options)
      .eq('status', 'sent')
      .eq('channel', 'in_app')
      .in('type', types)
      .or(
        `audience.in.(all,customers),and(audience.eq.user,user_id.eq.${userId})`,
      );
  }

  private async readIds(userId: string, ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const { data, error } = await this.supabase.client
      .from('notification_reads')
      .select('notification_id')
      .eq('user_id', userId)
      .in('notification_id', ids);
    if (error) this.fail('load read receipts', error);
    return new Set((data ?? []).map((row: { notification_id: string }) => row.notification_id));
  }

  /** Paginated in-app inbox for the signed-in customer, with read flags. */
  async listForCustomer(userId: string, page = 1, limit = 20) {
    const safeLimit = Math.min(Math.max(Math.trunc(limit) || 1, 1), 100);
    const safePage = Math.max(Math.trunc(page) || 1, 1);
    await this.releaseDue();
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
      this.customerQuery(userId, CUSTOMER_COLUMNS, types)
        .order('sent_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
        .range((safePage - 1) * safeLimit, safePage * safeLimit - 1),
      this.customerQuery(userId, 'id', types, { count: 'exact', head: true }),
      this.unreadCountFor(userId, types),
    ]);
    if (listResult.error) this.fail('list', listResult.error);
    if (countResult.error) this.fail('count', countResult.error);

    const rows = (listResult.data ?? []) as any[];
    const read = await this.readIds(
      userId,
      rows.map((row) => row.id),
    );
    const data = rows.map((row) => ({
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

  /** Unopened notifications among the newest ones (at most UNREAD_WINDOW). */
  async unreadCountFor(userId: string, types?: string[]) {
    if (!types) await this.releaseDue();
    const allowed = types ?? (await this.allowedTypes(userId));
    if (allowed.length === 0) return 0;

    const visible = await this.customerQuery(userId, 'id', allowed)
      .order('sent_at', { ascending: false, nullsFirst: false })
      .limit(UNREAD_WINDOW);
    if (visible.error) this.fail('count unread', visible.error);
    const ids = ((visible.data ?? []) as any[]).map((row) => row.id as string);
    const read = await this.readIds(userId, ids);
    return ids.filter((id) => !read.has(id)).length;
  }

  /** Mark one broadcast as read for this user (idempotent). */
  async markRead(userId: string, notificationId: string) {
    const types = await this.allowedTypes(userId);
    if (types.length === 0) throw new NotFoundException('Notification not found');

    const { data: exists, error: lookupError } = await this.customerQuery(
      userId,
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

    const visible = await this.customerQuery(userId, 'id', types).order(
      'sent_at',
      { ascending: false, nullsFirst: false },
    );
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
