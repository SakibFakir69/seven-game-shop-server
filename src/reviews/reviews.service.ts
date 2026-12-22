import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';

import { SupabaseService } from '../supabase/supabase.service.js';

export const REVIEW_COMMENT_MIN = 3;
export const REVIEW_COMMENT_MAX = 500;
const LANDING_LIMIT = 24;
const ADMIN_PAGE_SIZE = 20;

export type AdminReviewFilter = 'all' | 'landing' | 'new' | 'hidden';

const REVIEW_COLUMNS =
  'id, user_id, order_id, game_id, rating, comment, show_on_landing, is_hidden, created_at, updated_at';

/** "Rafsan Ahmed" -> "Rafsan A." so the landing page never shows full names. */
export function publicName(name: string | null | undefined): string {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'Verified customer';
  const first = parts[0].slice(0, 20);
  return parts.length > 1 ? `${first} ${parts[parts.length - 1][0].toUpperCase()}.` : first;
}

function cleanComment(value: string): string {
  // One line break at most between paragraphs; no runs of spaces.
  return value.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

@Injectable()
export class ReviewsService {
  private readonly logger = new Logger(ReviewsService.name);

  constructor(private readonly supabase: SupabaseService) {}

  private get db() {
    return this.supabase.client;
  }

  /** A customer rates one of their own delivered orders, once. */
  async create(userId: string, input: { orderId: string; rating: number; comment: string }) {
    const rating = Math.trunc(Number(input.rating));
    if (!(rating >= 1 && rating <= 5)) throw new BadRequestException('Choose 1 to 5 stars.');
    const comment = cleanComment(input.comment ?? '');
    if (comment.length < REVIEW_COMMENT_MIN || comment.length > REVIEW_COMMENT_MAX) {
      throw new BadRequestException(
        `Write ${REVIEW_COMMENT_MIN} to ${REVIEW_COMMENT_MAX} characters about your order.`,
      );
    }

    const { data: order, error: orderError } = await this.db
      .from('orders')
      .select('id, user_id, status, game_id')
      .eq('id', input.orderId)
      .maybeSingle();
    if (orderError) this.fail('load order', orderError);
    if (!order || order.user_id !== userId) throw new NotFoundException('Order not found');
    if (order.status !== 'delivered') {
      throw new ForbiddenException('You can review an order once it is delivered.');
    }

    const { data: existing, error: existingError } = await this.db
      .from('reviews')
      .select('id')
      .eq('order_id', order.id)
      .maybeSingle();
    if (existingError) this.fail('check review', existingError);
    if (existing) throw new ConflictException('You have already reviewed this order.');

    const now = new Date().toISOString();
    const { data, error } = await this.db
      .from('reviews')
      .insert({
        user_id: userId,
        order_id: order.id,
        game_id: order.game_id ?? null,
        rating,
        comment,
        show_on_landing: false,
        is_hidden: false,
        updated_at: now,
      })
      .select(REVIEW_COLUMNS)
      .single();
    if (error) {
      if (error.code === '23505') throw new ConflictException('You have already reviewed this order.');
      this.fail('save review', error);
    }
    return this.toCustomer(data);
  }

  /** The customer's own reviews, so My Orders can show what they wrote. */
  async listMine(userId: string) {
    const { data, error } = await this.db
      .from('reviews')
      .select(REVIEW_COLUMNS)
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(500);
    if (error) this.fail('load reviews', error);
    return (data ?? []).map((row: any) => this.toCustomer(row));
  }

  /** Reviews the admin chose for the landing page, plus the overall rating. */
  async landing() {
    const [picked, all] = await Promise.all([
      this.db
        .from('reviews')
        .select('id, user_id, game_id, rating, comment, created_at')
        .eq('show_on_landing', true)
        .eq('is_hidden', false)
        .order('created_at', { ascending: false })
        .limit(LANDING_LIMIT),
      this.db.from('reviews').select('rating').eq('is_hidden', false).limit(10000),
    ]);
    if (picked.error) this.fail('load landing reviews', picked.error);
    if (all.error) this.fail('load ratings', all.error);

    const rows: any[] = picked.data ?? [];
    const [names, games] = await Promise.all([
      this.namesFor(rows.map((row) => row.user_id)),
      this.gameNamesFor(rows.map((row) => row.game_id)),
    ]);

    const ratings = (all.data ?? []).map((row: any) => Number(row.rating) || 0).filter((r) => r > 0);
    const average = ratings.length
      ? Math.round((ratings.reduce((sum, r) => sum + r, 0) / ratings.length) * 10) / 10
      : null;

    return {
      summary: { average, count: ratings.length },
      reviews: rows.map((row) => ({
        id: row.id,
        name: publicName(names.get(row.user_id)),
        game: row.game_id ? (games.get(row.game_id) ?? null) : null,
        rating: row.rating,
        comment: row.comment,
        created_at: row.created_at,
      })),
    };
  }

  async adminList(input: { filter?: AdminReviewFilter; page?: number }) {
    const page = Math.max(1, Math.trunc(Number(input.page) || 1));
    const from = (page - 1) * ADMIN_PAGE_SIZE;
    let query = this.db
      .from('reviews')
      .select(REVIEW_COLUMNS, { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(from, from + ADMIN_PAGE_SIZE - 1);
    if (input.filter === 'landing') query = query.eq('show_on_landing', true).eq('is_hidden', false);
    if (input.filter === 'new') query = query.eq('show_on_landing', false).eq('is_hidden', false);
    if (input.filter === 'hidden') query = query.eq('is_hidden', true);

    const { data, error, count } = await query;
    if (error) this.fail('list reviews', error);
    const rows: any[] = data ?? [];

    const [users, games, orders] = await Promise.all([
      this.usersFor(rows.map((row) => row.user_id)),
      this.gameNamesFor(rows.map((row) => row.game_id)),
      this.orderNumbersFor(rows.map((row) => row.order_id)),
    ]);

    const total = count ?? rows.length;
    return {
      data: rows.map((row) => {
        const user = users.get(row.user_id);
        return {
          ...row,
          customer_name: user?.name ?? null,
          customer_email: user?.email ?? null,
          public_name: publicName(user?.name),
          game_name: row.game_id ? (games.get(row.game_id) ?? null) : null,
          order_number: orders.get(row.order_id) ?? null,
        };
      }),
      pagination: {
        page,
        limit: ADMIN_PAGE_SIZE,
        total,
        totalPages: Math.max(1, Math.ceil(total / ADMIN_PAGE_SIZE)),
      },
    };
  }

  /** Admin: put a review on the landing page, take it off, hide or unhide it. */
  async adminUpdate(id: string, patch: { showOnLanding?: boolean; isHidden?: boolean }) {
    const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (patch.showOnLanding !== undefined) update.show_on_landing = patch.showOnLanding;
    if (patch.isHidden !== undefined) {
      update.is_hidden = patch.isHidden;
      // A hidden review can never stay on the landing page.
      if (patch.isHidden) update.show_on_landing = false;
    }
    if (patch.showOnLanding && patch.isHidden === undefined) update.is_hidden = false;

    const { data, error } = await this.db
      .from('reviews')
      .update(update)
      .eq('id', id)
      .select(REVIEW_COLUMNS)
      .maybeSingle();
    if (error) this.fail('update review', error);
    if (!data) throw new NotFoundException('Review not found');
    return data;
  }

  private toCustomer(row: any) {
    return {
      id: row.id,
      order_id: row.order_id,
      rating: row.rating,
      comment: row.comment,
      created_at: row.created_at,
    };
  }

  private async usersFor(ids: string[]) {
    const unique = [...new Set(ids.filter(Boolean))];
    const map = new Map<string, { name: string | null; email: string | null }>();
    if (!unique.length) return map;
    const { data, error } = await this.db.from('users').select('id, name, email').in('id', unique);
    if (error) this.fail('load customers', error);
    for (const row of data ?? []) map.set(row.id, { name: row.name ?? null, email: row.email ?? null });
    return map;
  }

  private async namesFor(ids: string[]) {
    const users = await this.usersFor(ids);
    return new Map([...users].map(([id, user]) => [id, user.name]));
  }

  private async gameNamesFor(ids: Array<string | null>) {
    const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))];
    const map = new Map<string, string>();
    if (!unique.length) return map;
    const { data, error } = await this.db.from('games').select('id, name').in('id', unique);
    if (error) this.fail('load games', error);
    for (const row of data ?? []) map.set(row.id, row.name);
    return map;
  }

  private async orderNumbersFor(ids: string[]) {
    const unique = [...new Set(ids.filter(Boolean))];
    const map = new Map<string, string>();
    if (!unique.length) return map;
    const { data, error } = await this.db.from('orders').select('id, order_number').in('id', unique);
    if (error) this.fail('load orders', error);
    for (const row of data ?? []) map.set(row.id, row.order_number);
    return map;
  }

  private fail(action: string, error: { message?: string } | null): never {
    this.logger.error(`Reviews: ${action} failed: ${error?.message ?? 'unknown error'}`);
    throw new InternalServerErrorException('Unable to process reviews right now');
  }
}
