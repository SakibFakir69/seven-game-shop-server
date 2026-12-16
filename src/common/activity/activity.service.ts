import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';

import { SupabaseService } from '../../supabase/supabase.service.js';

export interface ActivityInput {
  actorId?: string | null;
  actorName?: string | null;
  actorEmail?: string | null;
  actorRole?: string | null;
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  description?: string | null;
  metadata?: Record<string, unknown>;
  ip?: string | null;
}

export interface ActivityListFilters {
  search?: string;
  action?: string;
  entityType?: string;
  actorId?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

@Injectable()
export class ActivityService {
  private readonly logger = new Logger(ActivityService.name);

  constructor(private readonly supabase: SupabaseService) {}

  /** Best-effort audit logging: never fail the caller's action. */
  async logSafe(input: ActivityInput): Promise<void> {
    try {
      const { error } = await this.supabase.client
        .from('activity_logs')
        .insert({
          actor_id: input.actorId ?? null,
          actor_name: input.actorName ?? null,
          actor_email: input.actorEmail ?? null,
          actor_role: input.actorRole ?? null,
          action: input.action,
          entity_type: input.entityType ?? null,
          entity_id: input.entityId ?? null,
          description: input.description ?? null,
          metadata: input.metadata ?? {},
          ip: input.ip ?? null,
        });
      if (error) {
        this.logger.warn(`Activity log failed: ${error.message}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Activity log failed: ${message}`);
    }
  }

  async list(filters: ActivityListFilters = {}) {
    const safeLimit = Number.isFinite(filters.limit)
      ? Math.min(Math.max(Math.trunc(filters.limit!), 1), 100)
      : 30;
    const safePage = Number.isFinite(filters.page)
      ? Math.max(Math.trunc(filters.page!), 1)
      : 1;
    const from = (safePage - 1) * safeLimit;
    const to = from + safeLimit - 1;

    let query = this.supabase.client
      .from('activity_logs')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(from, to);

    if (filters.actorId) query = query.eq('actor_id', filters.actorId);
    if (filters.action) query = query.eq('action', filters.action);
    if (filters.entityType) query = query.eq('entity_type', filters.entityType);
    if (filters.from) query = query.gte('created_at', filters.from);
    if (filters.to) query = query.lte('created_at', filters.to);

    const search = filters.search?.trim().replace(/[^A-Za-z0-9@._: -]/g, '');
    if (search) {
      const terms = [
        `action.ilike.%${search}%`,
        `description.ilike.%${search}%`,
        `actor_name.ilike.%${search}%`,
        `actor_email.ilike.%${search}%`,
        `entity_id.ilike.%${search}%`,
      ];
      query = query.or(terms.join(','));
    }

    const { data, error, count } = await query;
    if (error) throw new InternalServerErrorException('Unable to load activity logs');

    const [todayResult, weekResult, actorsResult] = await Promise.all([
      this.supabase.client
        .from('activity_logs')
        .select('id', { count: 'exact', head: true })
        .gte('created_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()),
      this.supabase.client
        .from('activity_logs')
        .select('id', { count: 'exact', head: true })
        .gte('created_at', new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()),
      this.supabase.client
        .from('activity_logs')
        .select('actor_id')
        .not('actor_id', 'is', null)
        .limit(2000),
    ]);

    const actorIds = new Set(
      (actorsResult.data ?? []).map((row: any) => row.actor_id).filter(Boolean),
    );

    return {
      data: data ?? [],
      pagination: {
        page: safePage,
        limit: safeLimit,
        total: count ?? 0,
        totalPages: count ? Math.ceil(count / safeLimit) : 0,
      },
      stats: {
        last24h: todayResult.count ?? 0,
        last7d: weekResult.count ?? 0,
        activeActors: actorIds.size,
      },
    };
  }
}
