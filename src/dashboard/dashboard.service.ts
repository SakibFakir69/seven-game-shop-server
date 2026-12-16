import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';

import { SupabaseService } from '../supabase/supabase.service.js';

const ORDER_STATUSES = [
  'pending',
  'submitted',
  'confirmed',
  'delivered',
  'rejected',
  'failed',
] as const;

interface RangeInput {
  range?: string;
  from?: string;
  to?: string;
}

interface ResolvedRange {
  key: string;
  label: string;
  from: Date;
  to: Date;
  previousFrom: Date;
  previousTo: Date;
}

function startOfDay(date: Date) {
  const d = new Date(date);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

function endOfDay(date: Date) {
  const d = new Date(date);
  d.setUTCHours(23, 59, 59, 999);
  return d;
}

function resolveRange(input: RangeInput): ResolvedRange {
  const now = new Date();
  const key = (input.range || '30d').toLowerCase();
  let from: Date;
  let to: Date = now;
  let label = 'Last 30 days';

  if (key === 'custom' && input.from && input.to) {
    from = new Date(input.from);
    to = new Date(input.to);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      throw new BadRequestException('Invalid date range');
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(input.from)) from = startOfDay(from);
    if (/^\d{4}-\d{2}-\d{2}$/.test(input.to)) to = endOfDay(to);
    if (from > to) throw new BadRequestException('`from` must be before `to`');
    label = `${input.from} → ${input.to}`;
  } else if (key === 'today' || key === '24h' || key === 'daily') {
    from = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    label = 'Last 24 hours';
  } else if (key === '7d' || key === 'weekly') {
    from = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    label = 'Last 7 days';
  } else if (key === '90d') {
    from = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
    label = 'Last 90 days';
  } else if (key === 'month') {
    const d = new Date(now);
    d.setUTCDate(1);
    from = startOfDay(d);
    label = 'This month';
  } else if (key === 'all') {
    from = new Date('2020-01-01T00:00:00.000Z');
    label = 'All time';
  } else {
    from = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    label = 'Last 30 days';
  }

  const span = Math.max(to.getTime() - from.getTime(), 60_000);
  const previousTo = new Date(from.getTime() - 1);
  const previousFrom = new Date(previousTo.getTime() - span);

  return {
    key: key === 'daily' ? 'today' : key,
    label,
    from,
    to,
    previousFrom,
    previousTo,
  };
}

function pctChange(current: number, previous: number): number {
  if (!previous) return current > 0 ? 100 : 0;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

function round(value: number) {
  return Math.round(value * 100) / 100;
}

@Injectable()
export class DashboardService {
  private readonly logger = new Logger(DashboardService.name);

  constructor(private readonly supabase: SupabaseService) {}

  private fail(action: string, error: unknown): never {
    const message =
      typeof error === 'object' && error && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    this.logger.error(`${action} failed: ${message}`);
    throw new InternalServerErrorException('Unable to load dashboard right now');
  }

  private async countOrders(startIso: string, endIso: string, statuses?: string[]) {
    let query = this.supabase.client
      .from('orders')
      .select('id', { count: 'exact', head: true })
      .gte('created_at', startIso)
      .lte('created_at', endIso);
    if (statuses && statuses.length === 1) query = query.eq('status', statuses[0]);
    else if (statuses && statuses.length > 1) query = query.in('status', statuses);
    const { count, error } = await query;
    if (error) this.fail('Count orders', error);
    return count ?? 0;
  }

  private async liveStatusCounts() {
    const entries = await Promise.all(
      ORDER_STATUSES.map(async (status) => {
        const { count, error } = await this.supabase.client
          .from('orders')
          .select('id', { count: 'exact', head: true })
          .eq('status', status);
        if (error) this.fail('Count live statuses', error);
        return [status, count ?? 0] as const;
      }),
    );
    return Object.fromEntries(entries) as Record<string, number>;
  }

  private async fetchOrdersInRange(startIso: string, endIso: string) {
    const pageSize = 1000;
    const rows: any[] = [];
    for (let page = 0; page < 100; page += 1) {
      const { data, error } = await this.supabase.client
        .from('orders')
        .select(
          'id, order_number, status, product_name, player_id, amount, cost_price, payment_method, payment_id, sender_number, game_id, package_id, user_id, created_at, completed_at',
        )
        .gte('created_at', startIso)
        .lte('created_at', endIso)
        .order('created_at', { ascending: true })
        .range(page * pageSize, page * pageSize + pageSize - 1);
      if (error) this.fail('Fetch orders', error);
      rows.push(...(data ?? []));
      if (!data || data.length < pageSize) break;
    }
    return rows;
  }

  private async revenueSummary(orders: any[]) {
    let sales = 0;
    let cogs = 0;
    let grossProfit = 0;
    let deliveredOrders = 0;
    let uncostedOrders = 0;

    for (const order of orders) {
      if (order.status !== 'delivered') continue;
      const amount = Number(order.amount) || 0;
      const cost =
        order.cost_price === null || order.cost_price === undefined
          ? null
          : Number(order.cost_price) || 0;
      deliveredOrders += 1;
      sales += amount;
      if (cost === null) {
        uncostedOrders += 1;
        grossProfit += amount;
      } else {
        cogs += cost;
        grossProfit += amount - cost;
      }
    }

    return {
      deliveredOrders,
      sales: round(sales),
      cogs: round(cogs),
      grossProfit: round(grossProfit),
      margin: sales > 0 ? round((grossProfit / sales) * 100) : 0,
      uncostedOrders,
    };
  }

  private async expenseTotal(from: Date, to: Date) {
    const { data, error } = await this.supabase.client
      .from('expenses')
      .select('amount')
      .gte('expense_date', from.toISOString().slice(0, 10))
      .lte('expense_date', to.toISOString().slice(0, 10));
    if (error) this.fail('Fetch expenses', error);
    return round((data ?? []).reduce((sum, row: any) => sum + (Number(row.amount) || 0), 0));
  }

  private async supplierBalance() {
    const { data, error } = await this.supabase.client
      .from('pin_batches')
      .select('quantity, unit_cost, amount_paid')
      .limit(5000);
    if (error) this.fail('Fetch supplier balances', error);
    let total = 0;
    let paid = 0;
    for (const row of data ?? []) {
      total += (Number(row.quantity) || 0) * (Number(row.unit_cost) || 0);
      paid += Number(row.amount_paid) || 0;
    }
    return { total: round(total), paid: round(paid), balance: round(Math.max(total - paid, 0)) };
  }

  private async activeInvestments() {
    const { data, error } = await this.supabase.client
      .from('investments')
      .select('amount')
      .eq('status', 'active');
    if (error) this.fail('Fetch investments', error);
    return round((data ?? []).reduce((sum, row: any) => sum + (Number(row.amount) || 0), 0));
  }

  private buildSeries(orders: any[], range: ResolvedRange) {
    const spanDays = (range.to.getTime() - range.from.getTime()) / (24 * 60 * 60 * 1000);
    const byMonth = spanDays > 120;
    const buckets = new Map<
      string,
      { month: boolean; orders: number; sales: number; profit: number }
    >();

    for (const order of orders) {
      const created = new Date(order.created_at);
      if (Number.isNaN(created.getTime())) continue;
      const key = byMonth
        ? created.toISOString().slice(0, 7)
        : created.toISOString().slice(0, 10);
      const bucket = buckets.get(key) ?? { month: byMonth, orders: 0, sales: 0, profit: 0 };
      bucket.orders += 1;
      if (order.status === 'delivered') {
        const amount = Number(order.amount) || 0;
        const cost = order.cost_price === null || order.cost_price === undefined
          ? 0
          : Number(order.cost_price) || 0;
        bucket.sales += amount;
        bucket.profit += amount - cost;
      }
      buckets.set(key, bucket);
    }

    return [...buckets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, bucket]) => ({
        date: key,
        label: key,
        orders: bucket.orders,
        sales: round(bucket.sales),
        profit: round(bucket.profit),
        month: bucket.month,
      }));
  }

  private async inventorySummary() {
    const [availableResult, soldResult, pinsResult] = await Promise.all([
      this.supabase.client
        .from('pins')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'available'),
      this.supabase.client
        .from('pins')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'sold'),
      this.supabase.client.from('pins').select('cost').eq('status', 'available').limit(5000),
    ]);
    if (pinsResult.error) this.fail('Fetch PIN stock', pinsResult.error);
    const stockValue = round(
      (pinsResult.data ?? []).reduce(
        (sum, row: any) => sum + (Number(row.cost) || 0),
        0,
      ),
    );
    return {
      availablePins: availableResult.count ?? 0,
      soldPins: soldResult.count ?? 0,
      stockValue,
    };
  }

  async overview(input: RangeInput = {}) {
    const range = resolveRange(input);
    const fromIso = range.from.toISOString();
    const toIso = range.to.toISOString();
    const previousFromIso = range.previousFrom.toISOString();
    const previousToIso = range.previousTo.toISOString();

    const [
      currentOrders,
      previousOrders,
      ordersCount,
      previousOrdersCount,
      liveCounts,
      previousOpenCount,
      newCustomers,
      previousNewCustomers,
      totalCustomers,
      expenses,
      previousExpenses,
      supplier,
      investments,
      inventory,
    ] = await Promise.all([
      this.fetchOrdersInRange(fromIso, toIso),
      this.fetchOrdersInRange(previousFromIso, previousToIso),
      this.countOrders(fromIso, toIso),
      this.countOrders(previousFromIso, previousToIso),
      this.liveStatusCounts(),
      this.countOrders(previousFromIso, previousToIso, ['pending', 'submitted', 'confirmed']),
      this.supabase.client
        .from('users')
        .select('id', { count: 'exact', head: true })
        .eq('role', 'customer')
        .eq('is_deleted', false)
        .gte('created_at', fromIso)
        .lte('created_at', toIso),
      this.supabase.client
        .from('users')
        .select('id', { count: 'exact', head: true })
        .eq('role', 'customer')
        .eq('is_deleted', false)
        .gte('created_at', previousFromIso)
        .lte('created_at', previousToIso),
      this.supabase.client
        .from('users')
        .select('id', { count: 'exact', head: true })
        .eq('role', 'customer')
        .eq('is_deleted', false),
      this.expenseTotal(range.from, range.to),
      this.expenseTotal(range.previousFrom, range.previousTo),
      this.supplierBalance(),
      this.activeInvestments(),
      this.inventorySummary(),
    ]);

    if (newCustomers.error) this.fail('Count new customers', newCustomers.error);
    if (previousNewCustomers.error) this.fail('Count previous customers', previousNewCustomers.error);
    if (totalCustomers.error) this.fail('Count customers', totalCustomers.error);

    const currentRev = await this.revenueSummary(currentOrders);
    const previousRev = await this.revenueSummary(previousOrders);

    const pendingOrdersLive =
      (liveCounts.pending ?? 0) + (liveCounts.submitted ?? 0) + (liveCounts.confirmed ?? 0);
    const pendingPaymentsLive = liveCounts.submitted ?? 0;
    const statusTotal = Object.values(liveCounts).reduce((sum, n) => sum + n, 0);

    const [recentResult, activityResult, auditResult] = await Promise.all([
      this.supabase.client
        .from('orders')
        .select(
          'id, order_number, status, product_name, player_id, amount, payment_method, payment_id, created_at, user_id',
        )
        .order('created_at', { ascending: false })
        .limit(8),
      this.supabase.client
        .from('activity_logs')
        .select('id, action, description, actor_name, actor_role, entity_type, entity_id, created_at')
        .order('created_at', { ascending: false })
        .limit(6),
      this.supabase.client
        .from('order_audit_logs')
        .select('id, action, actor_role, from_status, to_status, metadata, created_at, order_id')
        .order('created_at', { ascending: false })
        .limit(8),
    ]);

    const recentOrdersRaw = recentResult.data ?? [];
    const userIds = [...new Set(recentOrdersRaw.map((o: any) => o.user_id).filter(Boolean))];
    let usersById = new Map<string, { name: string | null; email: string | null }>();
    if (userIds.length > 0) {
      const { data: users } = await this.supabase.client
        .from('users')
        .select('id, name, email')
        .in('id', userIds);
      usersById = new Map((users ?? []).map((u: any) => [u.id, u]));
    }

    const recentOrders = recentOrdersRaw.map((order: any) => {
      const customer = usersById.get(order.user_id);
      return {
        id: order.id,
        order_number: order.order_number,
        product_name: order.product_name,
        player_id: order.player_id,
        amount: Number(order.amount) || 0,
        status: order.status,
        payment_method: order.payment_method,
        payment_id: order.payment_id,
        created_at: order.created_at,
        customer_name: customer?.name ?? null,
        customer_email: customer?.email ?? null,
      };
    });

    // Top games from delivered orders in range.
    const gameTotals = new Map<string, { orders: number; revenue: number; profit: number }>();
    for (const order of currentOrders) {
      if (order.status !== 'delivered' || !order.game_id) continue;
      const entry = gameTotals.get(order.game_id) ?? { orders: 0, revenue: 0, profit: 0 };
      const amount = Number(order.amount) || 0;
      const cost =
        order.cost_price === null || order.cost_price === undefined
          ? 0
          : Number(order.cost_price) || 0;
      entry.orders += 1;
      entry.revenue += amount;
      entry.profit += amount - cost;
      gameTotals.set(order.game_id, entry);
    }
    const gameIds = [...gameTotals.keys()];
    const gameNames = new Map<string, string>();
    if (gameIds.length > 0) {
      const { data: games } = await this.supabase.client
        .from('games')
        .select('id, name')
        .in('id', gameIds);
      for (const game of games ?? []) gameNames.set(game.id, game.name);
    }
    const topGames = [...gameTotals.entries()]
      .map(([gameId, stats]) => ({
        gameId,
        name: gameNames.get(gameId) ?? 'Unknown game',
        orders: stats.orders,
        revenue: round(stats.revenue),
        profit: round(stats.profit),
      }))
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 5);

    const activity = (activityResult.data ?? []).map((row: any) => ({
      id: row.id,
      action: row.action,
      description: row.description,
      actor_name: row.actor_name,
      actor_role: row.actor_role,
      entity_type: row.entity_type,
      entity_id: row.entity_id,
      created_at: row.created_at,
      source: 'activity',
    }));
    if (activity.length < 6) {
      for (const row of auditResult.data ?? []) {
        if (activity.length >= 6) break;
        activity.push({
          id: row.id,
          action: row.action,
          description: `Order status ${row.from_status ?? '—'} → ${row.to_status ?? '—'}`,
          actor_name: null,
          actor_role: row.actor_role,
          entity_type: 'orders',
          entity_id: row.order_id,
          created_at: row.created_at,
          source: 'order',
        } as any);
      }
    }

    const netProfit = round(currentRev.grossProfit - expenses);
    const previousNetProfit = round(previousRev.grossProfit - previousExpenses);

    return {
      range: {
        key: range.key,
        label: range.label,
        from: fromIso,
        to: toIso,
      },
      generatedAt: new Date().toISOString(),
      attention: {
        total: pendingOrdersLive,
        pending: liveCounts.pending ?? 0,
        verify: liveCounts.submitted ?? 0,
        deliver: liveCounts.confirmed ?? 0,
      },
      kpis: {
        sales: {
          value: currentRev.sales,
          previous: previousRev.sales,
          change: pctChange(currentRev.sales, previousRev.sales),
        },
        orders: {
          value: ordersCount,
          previous: previousOrdersCount,
          change: pctChange(ordersCount, previousOrdersCount),
        },
        customers: {
          value: newCustomers.count ?? 0,
          previous: previousNewCustomers.count ?? 0,
          change: pctChange(newCustomers.count ?? 0, previousNewCustomers.count ?? 0),
          total: totalCustomers.count ?? 0,
        },
        grossProfit: {
          value: currentRev.grossProfit,
          previous: previousRev.grossProfit,
          change: pctChange(currentRev.grossProfit, previousRev.grossProfit),
          margin: currentRev.margin,
        },
        netProfit: {
          value: netProfit,
          previous: previousNetProfit,
          change: pctChange(netProfit, previousNetProfit),
        },
        pendingOrders: {
          value: pendingOrdersLive,
          previous: previousOpenCount,
          change: pctChange(pendingOrdersLive, previousOpenCount),
        },
        pendingPayments: {
          value: pendingPaymentsLive,
          previous: 0,
          change: null,
        },
        averageOrderValue: {
          value: currentRev.deliveredOrders
            ? round(currentRev.sales / currentRev.deliveredOrders)
            : 0,
        },
        deliveredOrders: {
          value: currentRev.deliveredOrders,
          previous: previousRev.deliveredOrders,
          change: pctChange(currentRev.deliveredOrders, previousRev.deliveredOrders),
        },
      },
      revenue: {
        sales: currentRev.sales,
        cogs: currentRev.cogs,
        grossProfit: currentRev.grossProfit,
        margin: currentRev.margin,
        expenses,
        netProfit,
        supplierBalance: supplier.balance,
        supplierTotal: supplier.total,
        supplierPaid: supplier.paid,
        investments,
        uncostedOrders: currentRev.uncostedOrders,
      },
      salesSeries: this.buildSeries(currentOrders, range),
      statusCounts: liveCounts,
      statusTotal,
      recentOrders,
      activity,
      topGames,
      inventory,
    };
  }

  async navCounts() {
    const results = await Promise.all([
      this.supabase.client
        .from('orders')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'pending'),
      this.supabase.client
        .from('orders')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'submitted'),
      this.supabase.client
        .from('orders')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'confirmed'),
      this.supabase.client
        .from('support_tickets')
        .select('id', { count: 'exact', head: true })
        .in('status', ['open', 'in_progress']),
      this.supabase.client
        .from('coupons')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'active'),
      this.supabase.client
        .from('notifications')
        .select('id', { count: 'exact', head: true })
        .in('status', ['draft', 'scheduled']),
    ]);
    for (const result of results) {
      if (result.error) this.fail('Fetch nav counts', result.error);
    }
    return {
      orders: {
        pending: results[0].count ?? 0,
        submitted: results[1].count ?? 0,
        confirmed: results[2].count ?? 0,
        attention:
          (results[0].count ?? 0) +
          (results[1].count ?? 0) +
          (results[2].count ?? 0),
      },
      support: { open: results[3].count ?? 0 },
      coupons: { active: results[4].count ?? 0 },
      notifications: { pending: results[5].count ?? 0 },
    };
  }

  async search(rawQuery: string) {
    const q = rawQuery?.trim().replace(/[^A-Za-z0-9@._ -]/g, '').slice(0, 80);
    if (!q) {
      return { query: '', groups: { orders: [], customers: [], games: [], packages: [], coupons: [], support: [], banners: [] } };
    }
    const like = `%${q}%`;
    const uuid = /^[0-9a-f-]{36}$/i.test(q);

    const [
      orders,
      customers,
      games,
      packages,
      coupons,
      support,
      banners,
    ] = await Promise.all([
      this.supabase.client
        .from('orders')
        .select('id, order_number, status, product_name, amount')
        .or(
          [
            `order_number.ilike.${like}`,
            `product_name.ilike.${like}`,
            `player_id.ilike.${like}`,
            `payment_id.ilike.${like}`,
            ...(uuid ? [`id.eq.${q}`] : []),
          ].join(','),
        )
        .order('created_at', { ascending: false })
        .limit(5),
      this.supabase.client
        .from('users')
        .select('id, name, email, status')
        .eq('role', 'customer')
        .or(`email.ilike.${like},name.ilike.${like}${uuid ? `,id.eq.${q}` : ''}`)
        .limit(5),
      this.supabase.client
        .from('games')
        .select('id, name, slug, is_active')
        .or(`name.ilike.${like},slug.ilike.${like}`)
        .limit(5),
      this.supabase.client
        .from('packages')
        .select('id, name, selling_price, is_active')
        .ilike('name', like)
        .limit(5),
      this.supabase.client
        .from('coupons')
        .select('id, code, status, type, value')
        .or(`code.ilike.${like},description.ilike.${like}`)
        .limit(5),
      this.supabase.client
        .from('support_tickets')
        .select('id, subject, status')
        .or(`subject.ilike.${like},message.ilike.${like}`)
        .order('created_at', { ascending: false })
        .limit(5),
      this.supabase.client
        .from('banners')
        .select('id, title, is_active')
        .or(`title.ilike.${like},subtitle.ilike.${like}`)
        .limit(5),
    ]);

    return {
      query: q,
      groups: {
        orders: (orders.data ?? []).map((row: any) => ({
          id: row.id,
          title: row.order_number,
          subtitle: row.product_name,
          meta: `${row.status} • ৳${Number(row.amount || 0).toLocaleString('en-IN')}`,
          href: `/orders/${row.id}`,
        })),
        customers: (customers.data ?? []).map((row: any) => ({
          id: row.id,
          title: row.name || row.email,
          subtitle: row.email,
          meta: row.status,
          href: `/customers?search=${encodeURIComponent(row.email || '')}`,
        })),
        games: (games.data ?? []).map((row: any) => ({
          id: row.id,
          title: row.name,
          subtitle: row.slug,
          meta: row.is_active ? 'Active' : 'Inactive',
          href: `/games?search=${encodeURIComponent(row.name)}`,
        })),
        packages: (packages.data ?? []).map((row: any) => ({
          id: row.id,
          title: row.name,
          subtitle: 'Package',
          meta: `৳${Number(row.selling_price || 0).toLocaleString('en-IN')}`,
          href: `/packages?search=${encodeURIComponent(row.name)}`,
        })),
        coupons: (coupons.data ?? []).map((row: any) => ({
          id: row.id,
          title: row.code,
          subtitle: row.type,
          meta: row.status,
          href: `/coupons?search=${encodeURIComponent(row.code)}`,
        })),
        support: (support.data ?? []).map((row: any) => ({
          id: row.id,
          title: row.subject,
          subtitle: 'Support ticket',
          meta: row.status,
          href: `/support?search=${row.id}`,
        })),
        banners: (banners.data ?? []).map((row: any) => ({
          id: row.id,
          title: row.title || 'Banner',
          subtitle: 'Homepage banner',
          meta: row.is_active ? 'Active' : 'Inactive',
          href: `/banners?search=${encodeURIComponent(row.title || '')}`,
        })),
      },
    };
  }
}
