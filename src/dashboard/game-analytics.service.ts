import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';

import { fetchDeliveredOrders, saleInstant } from '../common/delivered-orders.js';
import { dhakaDate, dhakaDayStart } from '../common/dhaka-time.js';
import { SupabaseService } from '../supabase/supabase.service.js';

export const ANALYTICS_DAYS = [7, 15, 30] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const TOP_PRODUCTS = 10;

function round(value: number) {
  return Math.round(value * 100) / 100;
}

type Totals = { orders: number; units: number; sales: number; profit: number };

function emptyTotals(): Totals {
  return { orders: 0, units: 0, sales: 0, profit: 0 };
}

function add(totals: Totals, order: DeliveredRow) {
  const amount = Number(order.amount) || 0;
  const cost =
    order.cost_price === null || order.cost_price === undefined
      ? null
      : Number(order.cost_price) || 0;
  totals.orders += 1;
  totals.units += Math.max(1, Math.trunc(Number(order.quantity) || 1));
  totals.sales += amount;
  // Unknown cost adds no profit, as everywhere else.
  if (cost !== null) totals.profit += amount - cost;
}

function finish<T extends Totals>(totals: T): T {
  return { ...totals, sales: round(totals.sales), profit: round(totals.profit) };
}

type DeliveredRow = {
  id: string;
  amount: number | string | null;
  cost_price: number | string | null;
  quantity: number | null;
  game_id: string | null;
  package_id: string | null;
  product_name: string | null;
  created_at: string | null;
  completed_at: string | null;
};

/**
 * Sales per game for the last 7, 15 or 30 Bangladesh days: a daily chart,
 * a ranking of games and the best-selling products. Only delivered orders
 * count, on the day they were delivered.
 */
@Injectable()
export class GameAnalyticsService {
  private readonly logger = new Logger(GameAnalyticsService.name);

  constructor(private readonly supabase: SupabaseService) {}

  async gameSales(input: { days?: number; gameId?: string | null } = {}) {
    const days = (ANALYTICS_DAYS as readonly number[]).includes(Number(input.days))
      ? Number(input.days)
      : 7;
    const gameId = input.gameId?.trim() || null;

    // Whole Bangladesh days, today included.
    const today = dhakaDate(new Date());
    const start = new Date(dhakaDayStart(today).getTime() - (days - 1) * DAY_MS);
    const end = new Date();
    const dates = Array.from({ length: days }, (_, index) =>
      dhakaDate(new Date(start.getTime() + index * DAY_MS + DAY_MS / 2)),
    );

    const { rows, error } = await fetchDeliveredOrders<DeliveredRow>(
      this.supabase.client as any,
      'id, amount, cost_price, quantity, game_id, package_id, product_name, created_at, completed_at',
      start.toISOString(),
      end.toISOString(),
    );
    if (error) this.fail('load delivered orders', error);

    const { data: gameRows, error: gameError } = await this.supabase.client
      .from('games')
      .select('id, name')
      .order('name', { ascending: true });
    if (gameError) this.fail('load games', gameError);
    const gameName = new Map<string, string>(
      (gameRows ?? []).map((row: { id: string; name: string }) => [row.id, row.name]),
    );

    const daily = new Map(dates.map((date) => [date, emptyTotals()]));
    const games = new Map<string, Totals & { products: Map<string, Totals & { name: string }> }>();
    const products = new Map<
      string,
      Totals & { packageId: string | null; name: string; gameId: string | null }
    >();
    const total = emptyTotals();

    for (const order of rows) {
      const at = saleInstant(order);
      if (!at) continue;
      const productKey = order.package_id ?? `name:${order.product_name ?? 'Unknown'}`;
      const productName = order.product_name?.trim() || 'Unknown product';

      // The ranking of games always covers every game.
      const gameKey = order.game_id ?? 'unknown';
      const game = games.get(gameKey) ?? { ...emptyTotals(), products: new Map() };
      add(game, order);
      const gameProduct = game.products.get(productKey) ?? { ...emptyTotals(), name: productName };
      add(gameProduct, order);
      game.products.set(productKey, gameProduct);
      games.set(gameKey, game);

      // Chart, totals and product list follow the chosen game.
      if (gameId && order.game_id !== gameId) continue;
      const day = daily.get(dhakaDate(at));
      if (day) add(day, order);
      add(total, order);
      const product = products.get(productKey) ?? {
        ...emptyTotals(),
        packageId: order.package_id,
        name: productName,
        gameId: order.game_id,
      };
      add(product, order);
      products.set(productKey, product);
    }

    const topOf = (map: Map<string, Totals & { name: string }>) => {
      let best: (Totals & { name: string }) | null = null;
      for (const item of map.values()) {
        if (!best || item.units > best.units || (item.units === best.units && item.sales > best.sales)) {
          best = item;
        }
      }
      return best ? { name: best.name, orders: best.orders, units: best.units } : null;
    };

    return {
      days,
      gameId,
      from: dates[0],
      to: dates[dates.length - 1],
      totals: finish(total),
      daily: dates.map((date) => ({ date, ...finish(daily.get(date)!) })),
      games: [...games.entries()]
        .map(([id, game]) => ({
          gameId: id === 'unknown' ? null : id,
          name: id === 'unknown' ? 'Unknown game' : (gameName.get(id) ?? 'Deleted game'),
          ...finish({ orders: game.orders, units: game.units, sales: game.sales, profit: game.profit }),
          topProduct: topOf(game.products),
        }))
        .sort((a, b) => b.sales - a.sales || b.orders - a.orders),
      products: [...products.values()]
        .map((product) => ({
          ...finish(product),
          gameName: product.gameId ? (gameName.get(product.gameId) ?? 'Deleted game') : 'Unknown game',
        }))
        .sort((a, b) => b.units - a.units || b.sales - a.sales)
        .slice(0, TOP_PRODUCTS),
    };
  }

  private fail(action: string, error: { message?: string } | null): never {
    this.logger.error(`Game analytics: ${action} failed: ${error?.message ?? 'unknown error'}`);
    throw new InternalServerErrorException('Unable to load analytics right now');
  }
}
