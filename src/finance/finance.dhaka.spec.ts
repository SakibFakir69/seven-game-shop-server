import { describe, expect, it } from 'vitest';

import { dhakaDate, dhakaDayEnd, dhakaDayStart, dhakaMonth } from '../common/dhaka-time.js';
import { createFakeSupabase } from '../testing/fake-supabase.js';
import { FinanceService } from './finance.service.js';

function order(id: string, amount: number, cost: number | null, createdAt: string, completedAt: string | null, status = 'delivered') {
  return { id, order_number: id, status, amount, cost_price: cost, game_id: 'g1', package_id: 'p1', created_at: createdAt, completed_at: completedAt };
}

describe('Bangladesh time', () => {
  it('puts 2 AM Dhaka on the Dhaka day and month', () => {
    // 2026-02-28T20:00Z is 1 March 02:00 in Dhaka.
    expect(dhakaDate('2026-02-28T20:00:00.000Z')).toBe('2026-03-01');
    expect(dhakaMonth('2026-02-28T20:00:00.000Z')).toBe('2026-03');
    expect(dhakaDayStart('2026-03-01').toISOString()).toBe('2026-02-28T18:00:00.000Z');
    expect(dhakaDayEnd('2026-03-01').toISOString()).toBe('2026-03-01T17:59:59.999Z');
  });
});

describe('FinanceService.profitLoss', () => {
  function build(orders: any[], expenses: any[] = []) {
    const db = { orders, expenses, games: [{ id: 'g1', name: 'MLBB' }] };
    return new FinanceService(createFakeSupabase(db) as any);
  }

  it('counts a sale on the Bangladesh day it was delivered', async () => {
    const service = build([
      // Placed 28 Feb, delivered 1 March 02:00 Dhaka -> March.
      order('a', 100, 80, '2026-02-28T10:00:00.000Z', '2026-02-28T20:00:00.000Z'),
      // Delivered 28 Feb 23:00 Dhaka -> February, not in range.
      order('b', 500, 400, '2026-02-28T10:00:00.000Z', '2026-02-28T17:00:00.000Z'),
      // Not delivered: never revenue.
      order('c', 900, 800, '2026-03-01T10:00:00.000Z', null, 'failed'),
    ]);

    const report = await service.profitLoss('2026-03-01', '2026-03-01');

    expect(report.summary.revenue).toBe(100);
    expect(report.summary.cogs).toBe(80);
    expect(report.summary.grossProfit).toBe(20);
    expect(report.series.map((row) => row.date)).toEqual(['2026-03-01']);
  });

  it('keeps the chart in step with the totals', async () => {
    const service = build(
      [
        order('a', 100, 70, '2026-03-01T01:00:00.000Z', '2026-03-01T02:00:00.000Z'),
        order('b', 250, 200, '2026-03-01T05:00:00.000Z', '2026-03-02T05:00:00.000Z'),
        // Older row without completed_at falls back to when it was placed.
        order('c', 50, 40, '2026-03-02T05:00:00.000Z', null),
      ],
      [{ id: 'e1', title: 'Ads', category: 'Marketing', amount: 30, expense_date: '2026-03-02' }],
    );

    const report = await service.profitLoss('2026-03-01', '2026-03-02');
    const sum = (key: 'revenue' | 'grossProfit' | 'expenses') =>
      report.series.reduce((total, row) => total + row[key], 0);

    expect(report.summary.revenue).toBe(400);
    expect(sum('revenue')).toBe(report.summary.revenue);
    expect(sum('grossProfit')).toBe(report.summary.grossProfit);
    expect(sum('expenses')).toBe(report.summary.expenses);
    expect(report.summary.netProfit).toBe(400 - 310 - 30);
  });
});
