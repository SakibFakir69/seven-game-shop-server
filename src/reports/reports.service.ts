import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';

import { SupabaseService } from '../supabase/supabase.service.js';

interface ProfitFilters {
  from?: string;
  to?: string;
  gameId?: string;
  packageId?: string;
}

interface Bucket {
  orders: number;
  revenue: number;
  cost: number;
  profit: number;
  uncostedOrders: number;
  uncostedRevenue: number;
}

interface OrderRow {
  id: string;
  order_number: string;
  amount: number | string;
  cost_price: number | string | null;
  quantity: number;
  game_id: string | null;
  package_id: string | null;
  created_at: string;
  completed_at: string | null;
}

function emptyBucket(): Bucket {
  return {
    orders: 0,
    revenue: 0,
    cost: 0,
    profit: 0,
    uncostedOrders: 0,
    uncostedRevenue: 0,
  };
}

function round(value: number) {
  return Math.round(value * 100) / 100;
}

@Injectable()
export class ReportsService {
  private readonly logger = new Logger(ReportsService.name);

  constructor(private readonly supabase: SupabaseService) {}

  private fail(action: string, error: unknown): never {
    const message =
      typeof error === 'object' && error && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    this.logger.error(`${action} failed: ${message}`);
    throw new InternalServerErrorException('Unable to build report right now');
  }

  private parseRange(from?: string, to?: string) {
    const now = new Date();
    const defaultFrom = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    const start = from ? new Date(from) : defaultFrom;
    const end = to ? new Date(to) : now;

    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      throw new BadRequestException('Invalid date range');
    }

    // A date-only `to` should include the whole day.
    if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
      end.setUTCHours(23, 59, 59, 999);
    }

    if (start.getTime() > end.getTime()) {
      throw new BadRequestException('`from` must be before `to`');
    }

    return { start, end };
  }

  private addToBucket(
    bucket: Bucket,
    amount: number,
    cost: number | null,
  ) {
    bucket.orders += 1;
    bucket.revenue += amount;

    if (cost === null) {
      bucket.uncostedOrders += 1;
      bucket.uncostedRevenue += amount;
      bucket.profit += amount;
    } else {
      bucket.cost += cost;
      bucket.profit += amount - cost;
    }
  }

  private finalizeBucket(bucket: Bucket) {
    return {
      deliveredOrders: bucket.orders,
      revenue: round(bucket.revenue),
      cost: round(bucket.cost),
      profit: round(bucket.profit),
      margin:
        bucket.revenue > 0
          ? round((bucket.profit / bucket.revenue) * 100)
          : 0,
      averageProfit:
        bucket.orders > 0 ? round(bucket.profit / bucket.orders) : 0,
      uncostedOrders: bucket.uncostedOrders,
      uncostedRevenue: round(bucket.uncostedRevenue),
    };
  }

  /**
   * Profit = delivered order amount - cost of the PIN (or package cost) that
   * was actually sold. Only `delivered` orders count; rejected/failed/pending
   * orders are excluded.
   *
   * Orders are attributed to the range by creation date.
   */
  async profit(filters: ProfitFilters = {}) {
    const { start, end } = this.parseRange(filters.from, filters.to);

    const pageSize = 1000;
    const rows: OrderRow[] = [];

    for (let page = 0; page < 100; page += 1) {
      let query = this.supabase.client
        .from('orders')
        .select(
          'id, order_number, amount, cost_price, quantity, game_id, package_id, created_at, completed_at',
        )
        .eq('status', 'delivered')
        .gte('created_at', start.toISOString())
        .lte('created_at', end.toISOString())
        .order('created_at', { ascending: true })
        .range(page * pageSize, page * pageSize + pageSize - 1);

      if (filters.gameId) query = query.eq('game_id', filters.gameId);
      if (filters.packageId) query = query.eq('package_id', filters.packageId);

      const { data, error } = await query;
      if (error) this.fail('Fetch delivered orders', error);

      rows.push(...((data ?? []) as unknown as OrderRow[]));
      if (!data || data.length < pageSize) break;
    }

    const summary = emptyBucket();
    const byGame = new Map<string, Bucket>();
    const byPackage = new Map<string, Bucket>();
    const byDay = new Map<string, Bucket>();

    for (const row of rows) {
      const amount = Number(row.amount) || 0;
      const cost =
        row.cost_price === null || row.cost_price === undefined
          ? null
          : Number(row.cost_price) || 0;

      this.addToBucket(summary, amount, cost);

      const gameKey = row.game_id ?? 'none';
      if (!byGame.has(gameKey)) byGame.set(gameKey, emptyBucket());
      this.addToBucket(byGame.get(gameKey)!, amount, cost);

      const packageKey = row.package_id ?? 'none';
      if (!byPackage.has(packageKey)) byPackage.set(packageKey, emptyBucket());
      this.addToBucket(byPackage.get(packageKey)!, amount, cost);

      const dayKey = (row.completed_at ?? row.created_at ?? '').slice(0, 10);
      if (dayKey) {
        if (!byDay.has(dayKey)) byDay.set(dayKey, emptyBucket());
        this.addToBucket(byDay.get(dayKey)!, amount, cost);
      }
    }

    const gameIds = [
      ...new Set(rows.map((r) => r.game_id).filter((id): id is string => !!id)),
    ];
    const packageIds = [
      ...new Set(
        rows.map((r) => r.package_id).filter((id): id is string => !!id),
      ),
    ];

    const gameNames = new Map<string, string>();
    const packageInfo = new Map<
      string,
      { name: string; gameId: string | null; gameName: string | null }
    >();

    if (gameIds.length > 0) {
      const { data, error } = await this.supabase.client
        .from('games')
        .select('id, name')
        .in('id', gameIds);

      if (error) this.fail('Fetch games', error);
      for (const game of data ?? []) gameNames.set(game.id, game.name);
    }

    if (packageIds.length > 0) {
      const { data, error } = await this.supabase.client
        .from('packages')
        .select('id, name, game_id, games(id, name)')
        .in('id', packageIds);

      if (error) this.fail('Fetch packages', error);
      for (const pkg of data ?? []) {
        const game: any = (pkg as any).games;
        packageInfo.set(pkg.id, {
          name: pkg.name,
          gameId: pkg.game_id ?? null,
          gameName: game?.name ?? null,
        });
      }
    }

    const finalizedSummary = this.finalizeBucket(summary);

    const gameRows = [...byGame.entries()]
      .map(([gameId, bucket]) => ({
        gameId: gameId === 'none' ? null : gameId,
        gameName:
          gameId === 'none'
            ? 'Legacy / no game'
            : (gameNames.get(gameId) ?? 'Unknown game'),
        ...this.finalizeBucket(bucket),
      }))
      .sort((a, b) => b.revenue - a.revenue);

    const packageRows = [...byPackage.entries()]
      .map(([packageId, bucket]) => {
        const info = packageInfo.get(packageId);
        return {
          packageId: packageId === 'none' ? null : packageId,
          packageName:
            packageId === 'none'
              ? 'Legacy / no package'
              : (info?.name ?? 'Unknown package'),
          gameId: info?.gameId ?? null,
          gameName: info?.gameName ?? null,
          ...this.finalizeBucket(bucket),
        };
      })
      .sort((a, b) => b.profit - a.profit);

    const dayRows = [...byDay.entries()]
      .map(([date, bucket]) => ({
        date,
        ...this.finalizeBucket(bucket),
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    return {
      range: {
        from: start.toISOString(),
        to: end.toISOString(),
        basedOn: 'order_created_at',
      },
      summary: finalizedSummary,
      byGame: gameRows,
      byPackage: packageRows,
      byDay: dayRows,
      ...(finalizedSummary.uncostedOrders > 0
        ? {
            warning: `${finalizedSummary.uncostedOrders} delivered order(s) have no cost recorded. Their full amount is counted as profit. Set the package cost price or deliver them with a PIN.`,
          }
        : {}),
    };
  }
}
