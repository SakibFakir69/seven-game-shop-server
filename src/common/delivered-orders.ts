import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Delivered orders whose sale falls in [startIso, endIso].
 *
 * A sale counts on the day it was delivered (`completed_at`), so totals,
 * daily charts and monthly figures all agree. Old rows delivered before
 * `completed_at` was recorded fall back to `created_at`.
 */
export async function fetchDeliveredOrders<T = any>(
  client: SupabaseClient,
  columns: string,
  startIso: string,
  endIso: string,
  narrow: (query: any) => any = (q) => q,
): Promise<{ rows: T[]; error: { message?: string } | null }> {
  const pageSize = 1000;
  const rows: T[] = [];

  const run = async (dateColumn: 'completed_at' | 'created_at', legacy: boolean) => {
    for (let page = 0; page < 100; page += 1) {
      let query = client
        .from('orders')
        .select(columns)
        .eq('status', 'delivered')
        .gte(dateColumn, startIso)
        .lte(dateColumn, endIso);
      if (legacy) query = query.is('completed_at', null);
      query = narrow(query)
        .order(dateColumn, { ascending: true })
        .order('id', { ascending: true })
        .range(page * pageSize, page * pageSize + pageSize - 1);
      const { data, error } = await query;
      if (error) return error;
      rows.push(...((data ?? []) as T[]));
      if (!data || data.length < pageSize) return null;
    }
    return null;
  };

  const error = (await run('completed_at', false)) ?? (await run('created_at', true));
  return { rows, error };
}

/** The day a delivered order counts as sold, in Bangladesh time. */
export function saleInstant(order: { completed_at?: string | null; created_at?: string | null }) {
  return order.completed_at ?? order.created_at ?? null;
}
