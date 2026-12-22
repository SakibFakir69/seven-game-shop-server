import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeSupabase } from '../testing/fake-supabase.js';
import { GameAnalyticsService } from './game-analytics.service.js';

// "Now" is 22 Dec 2026, 12:00 in Dhaka.
const NOW = new Date('2026-12-22T06:00:00.000Z');

function order(
  id: string,
  game: string,
  pkg: string,
  name: string,
  amount: number,
  cost: number | null,
  completedAt: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    status: 'delivered',
    game_id: game,
    package_id: pkg,
    product_name: name,
    quantity: 1,
    amount,
    cost_price: cost,
    created_at: completedAt,
    completed_at: completedAt,
    ...extra,
  };
}

function build(orders: any[]) {
  const db = {
    orders,
    games: [
      { id: 'ff', name: 'Free Fire' },
      { id: 'ml', name: 'Mobile Legends' },
    ],
  };
  return new GameAnalyticsService(createFakeSupabase(db) as any);
}

describe('GameAnalyticsService.gameSales', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  const orders = [
    order('1', 'ff', 'ff-100', '100 Diamonds', 100, 80, '2026-12-22T04:00:00.000Z'),
    order('2', 'ff', 'ff-100', '100 Diamonds', 100, 80, '2026-12-21T04:00:00.000Z'),
    order('3', 'ff', 'ff-500', '500 Diamonds', 450, null, '2026-12-21T04:00:00.000Z'),
    order('4', 'ml', 'ml-86', '86 Diamonds', 150, 120, '2026-12-20T04:00:00.000Z', { quantity: 3 }),
    // Ten days ago: in the 15-day view only.
    order('5', 'ml', 'ml-86', '86 Diamonds', 150, 120, '2026-12-12T04:00:00.000Z'),
    // Not delivered: never counted.
    order('6', 'ff', 'ff-100', '100 Diamonds', 100, 80, '2026-12-22T04:00:00.000Z', { status: 'pending' }),
  ];

  it('gives one point per Bangladesh day and ranks games and products', async () => {
    const report = await build(orders).gameSales({ days: 7 });

    expect(report.daily).toHaveLength(7);
    expect(report.from).toBe('2026-12-16');
    expect(report.to).toBe('2026-12-22');
    expect(report.daily.at(-1)).toMatchObject({ date: '2026-12-22', orders: 1, sales: 100, profit: 20 });
    // Unknown cost adds sales but no profit.
    expect(report.daily.at(-2)).toMatchObject({ date: '2026-12-21', orders: 2, sales: 550, profit: 20 });
    expect(report.totals).toMatchObject({ orders: 4, sales: 800, profit: 70 });

    expect(report.games.map((game) => game.name)).toEqual(['Free Fire', 'Mobile Legends']);
    expect(report.games[0].topProduct).toMatchObject({ name: '100 Diamonds', units: 2 });
    // Units count the quantity bought.
    expect(report.products[0]).toMatchObject({ name: '86 Diamonds', units: 3, gameName: 'Mobile Legends' });
  });

  it('covers 15 days when asked', async () => {
    const report = await build(orders).gameSales({ days: 15 });
    expect(report.daily).toHaveLength(15);
    expect(report.totals.orders).toBe(5);
  });

  it('narrows the chart and products to one game, but still ranks every game', async () => {
    const report = await build(orders).gameSales({ days: 7, gameId: 'ff' });
    expect(report.totals).toMatchObject({ orders: 3, sales: 650 });
    expect(report.products.map((product) => product.name)).toEqual(['100 Diamonds', '500 Diamonds']);
    expect(report.games).toHaveLength(2);
  });

  it('falls back to 7 days for any other value', async () => {
    const report = await build(orders).gameSales({ days: 3 });
    expect(report.days).toBe(7);
  });
});
