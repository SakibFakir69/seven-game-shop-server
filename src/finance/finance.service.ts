import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';

import { fetchDeliveredOrders, saleInstant } from '../common/delivered-orders.js';
import {
  dhakaDate,
  dhakaDayEnd,
  dhakaDayStart,
  dhakaMonth,
  parseDhakaRange,
} from '../common/dhaka-time.js';
import { SupabaseService } from '../supabase/supabase.service.js';

function round(value: number) {
  return Math.round(value * 100) / 100;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Accepts `YYYY-MM-DD` or a full timestamp and returns an ISO timestamp.
 * A bare date is stored at noon Bangladesh time (06:00 UTC), so it is the
 * same calendar day in UTC and in Dhaka.
 */
function toPurchaseTimestamp(value: string): string | null {
  const trimmed = value.trim();
  if (DATE_ONLY.test(trimmed)) return `${trimmed}T06:00:00.000Z`;
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/** A filter bound: bare dates are whole Bangladesh days. */
function toFilterBound(value: string, endOfDay = false): string | null {
  const trimmed = value.trim();
  if (DATE_ONLY.test(trimmed)) {
    return (endOfDay ? dhakaDayEnd(trimmed) : dhakaDayStart(trimmed)).toISOString();
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function parseDateRange(from?: string, to?: string, fallbackDays = 30) {
  const { start, end } = parseDhakaRange(from, to, fallbackDays);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new BadRequestException('Invalid date range');
  }
  if (start.getTime() > end.getTime()) throw new BadRequestException('`from` must be before `to`');
  return { start, end };
}

export interface PurchaseInput {
  supplier?: string;
  amount?: number;
  cost?: number;
  reference?: string | null;
  note?: string | null;
  purchasedAt?: string;
}

export interface ExpenseInput {
  title?: string;
  category?: string;
  amount?: number;
  paymentMethod?: string | null;
  vendor?: string | null;
  reference?: string | null;
  expenseDate?: string;
  notes?: string | null;
}

export interface InvestmentInput {
  investorName?: string;
  amount?: number;
  investmentType?: 'capital' | 'equity' | 'loan' | 'other';
  status?: 'active' | 'returned' | 'withdrawn';
  expectedReturn?: number | null;
  investedAt?: string;
  notes?: string | null;
}

@Injectable()
export class FinanceService {
  constructor(private readonly supabase: SupabaseService) {}

  private fail(action: string, error: unknown): never {
    const message =
      typeof error === 'object' && error && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    throw new InternalServerErrorException(`Unable to ${action} right now (${message})`);
  }

  private shapePurchase(row: any) {
    return {
      ...row,
      supplier: String(row.supplier ?? ''),
      amount: round(Number(row.amount) || 0),
      cost: round(Number(row.cost) || 0),
    };
  }

  async listPurchases(filters: {
    search?: string;
    supplier?: string;
    from?: string;
    to?: string;
    page?: number;
    limit?: number;
  } = {}) {
    const safeLimit = Number.isFinite(filters.limit)
      ? Math.min(Math.max(Math.trunc(filters.limit!), 1), 100)
      : 20;
    const safePage = Number.isFinite(filters.page)
      ? Math.max(Math.trunc(filters.page!), 1)
      : 1;
    const rangeFrom = (safePage - 1) * safeLimit;
    const rangeTo = rangeFrom + safeLimit - 1;

    let query = this.supabase.client
      .from('purchases')
      .select('*', { count: 'exact' })
      .order('purchased_at', { ascending: false })
      .order('created_at', { ascending: false })
      .range(rangeFrom, rangeTo);

    const supplierFilter = filters.supplier?.trim().replace(/[^A-Za-z0-9 ._&-]/g, '');
    if (supplierFilter) query = query.ilike('supplier', `%${supplierFilter}%`);
    if (filters.from) {
      const fromIso = toFilterBound(filters.from);
      if (!fromIso) throw new BadRequestException('Invalid `from` date');
      query = query.gte('purchased_at', fromIso);
    }
    if (filters.to) {
      const toIso = toFilterBound(filters.to, true);
      if (!toIso) throw new BadRequestException('Invalid `to` date');
      query = query.lte('purchased_at', toIso);
    }
    const search = filters.search?.trim().replace(/[^A-Za-z0-9@._ -]/g, '');
    if (search) {
      query = query.or(
        `supplier.ilike.%${search}%,reference.ilike.%${search}%,note.ilike.%${search}%`,
      );
    }

    const [listResult, statsResult] = await Promise.all([
      query,
      this.supabase.client
        .from('purchases')
        .select('supplier, cost, purchased_at')
        .limit(10000),
    ]);
    if (listResult.error) this.fail('load purchases', listResult.error);
    if (statsResult.error) this.fail('load purchase stats', statsResult.error);

    const all = statsResult.data ?? [];
    const monthPrefix = dhakaMonth(new Date());
    const suppliers = new Set(
      all
        .map((row: any) => String(row.supplier ?? '').trim().toLowerCase())
        .filter(Boolean),
    );
    const sum = (rows: any[]) =>
      round(rows.reduce((total, row: any) => total + (Number(row.cost) || 0), 0));

    return {
      data: (listResult.data ?? []).map((row: any) => this.shapePurchase(row)),
      pagination: {
        page: safePage,
        limit: safeLimit,
        total: listResult.count ?? 0,
        totalPages: listResult.count ? Math.ceil(listResult.count / safeLimit) : 0,
      },
      stats: {
        totalPurchases: all.length,
        totalAmount: sum(all),
        thisMonth: sum(
          all.filter((row: any) => row.purchased_at && dhakaMonth(row.purchased_at) === monthPrefix),
        ),
        suppliers: suppliers.size,
      },
    };
  }

  async createPurchase(dto: PurchaseInput, actorId: string) {
    const supplier = dto.supplier?.trim();
    if (!supplier || supplier.length < 2) {
      throw new BadRequestException('Supplier is required');
    }
    const amount = round(Number(dto.amount));
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Amount must be greater than 0');
    }
    const cost = round(Number(dto.cost));
    if (!Number.isFinite(cost) || cost <= 0) {
      throw new BadRequestException('Cost must be greater than 0');
    }

    let purchasedAt = new Date().toISOString();
    if (dto.purchasedAt) {
      const parsed = toPurchaseTimestamp(dto.purchasedAt);
      if (!parsed) throw new BadRequestException('Invalid purchase date');
      purchasedAt = parsed;
    }

    const { data, error } = await this.supabase.client
      .from('purchases')
      .insert({
        supplier,
        amount,
        cost,
        reference: dto.reference?.trim() || null,
        note: dto.note?.trim() || null,
        purchased_at: purchasedAt,
        created_by: actorId,
      })
      .select()
      .single();
    if (error) this.fail('record purchase', error);
    return this.shapePurchase(data);
  }

  async updatePurchase(id: string, dto: PurchaseInput) {
    const updates: Record<string, unknown> = {};
    if (dto.supplier !== undefined) {
      const supplier = dto.supplier.trim();
      if (supplier.length < 2) throw new BadRequestException('Supplier is required');
      updates.supplier = supplier;
    }
    if (dto.amount !== undefined) {
      const amount = round(Number(dto.amount));
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new BadRequestException('Amount must be greater than 0');
      }
      updates.amount = amount;
    }
    if (dto.cost !== undefined) {
      const cost = round(Number(dto.cost));
      if (!Number.isFinite(cost) || cost <= 0) {
        throw new BadRequestException('Cost must be greater than 0');
      }
      updates.cost = cost;
    }
    if (dto.reference !== undefined) updates.reference = dto.reference?.trim() || null;
    if (dto.note !== undefined) updates.note = dto.note?.trim() || null;
    if (dto.purchasedAt !== undefined) {
      const parsed = toPurchaseTimestamp(dto.purchasedAt);
      if (!parsed) throw new BadRequestException('Invalid purchase date');
      updates.purchased_at = parsed;
    }
    if (Object.keys(updates).length === 0) {
      throw new BadRequestException('No fields provided to update');
    }
    updates.updated_at = new Date().toISOString();

    const { data, error } = await this.supabase.client
      .from('purchases')
      .update(updates)
      .eq('id', id)
      .select()
      .maybeSingle();
    if (error) this.fail('update purchase', error);
    if (!data) throw new NotFoundException('Purchase not found');
    return this.shapePurchase(data);
  }

  async removePurchase(id: string) {
    const { data, error } = await this.supabase.client
      .from('purchases')
      .delete()
      .eq('id', id)
      .select('id')
      .maybeSingle();
    if (error) this.fail('delete purchase', error);
    if (!data) throw new NotFoundException('Purchase not found');
    return { deleted: true, id };
  }

  async supplierBalance() {
    const { data, error } = await this.supabase.client
      .from('purchases')
      .select('supplier, cost, purchased_at')
      .order('purchased_at', { ascending: false })
      .limit(10000);
    if (error) this.fail('load supplier spending', error);

    const monthPrefix = dhakaMonth(new Date());
    let thisMonth = 0;
    const bySupplier = new Map<
      string,
      { supplier: string; purchases: number; totalAmount: number; lastPurchaseAt: string | null }
    >();

    for (const row of data ?? []) {
      const name = String(row.supplier ?? '').trim() || 'Unassigned supplier';
      const key = name.toLowerCase();
      const cost = Number(row.cost) || 0;
      const entry =
        bySupplier.get(key) ?? { supplier: name, purchases: 0, totalAmount: 0, lastPurchaseAt: null };
      entry.purchases += 1;
      entry.totalAmount += cost;
      if (!entry.lastPurchaseAt || String(row.purchased_at) > entry.lastPurchaseAt) {
        entry.lastPurchaseAt = row.purchased_at;
      }
      bySupplier.set(key, entry);
      if (row.purchased_at && dhakaMonth(row.purchased_at) === monthPrefix) thisMonth += cost;
    }

    const rows = [...bySupplier.values()]
      .map((row) => ({
        ...row,
        totalAmount: round(row.totalAmount),
      }))
      .sort((a, b) => b.totalAmount - a.totalAmount);

    return {
      data: rows,
      totals: {
        suppliers: rows.length,
        purchases: rows.reduce((total, row) => total + row.purchases, 0),
        totalAmount: round(rows.reduce((total, row) => total + row.totalAmount, 0)),
        thisMonth: round(thisMonth),
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Expenses
  // ---------------------------------------------------------------------------

  private shapeExpense(row: any) {
    return { ...row, amount: Number(row.amount) || 0 };
  }

  async listExpenses(filters: {
    search?: string;
    category?: string;
    from?: string;
    to?: string;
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
      .from('expenses')
      .select('*', { count: 'exact' })
      .order('expense_date', { ascending: false })
      .order('created_at', { ascending: false })
      .range(from, to);
    if (filters.category && filters.category !== 'all') query = query.eq('category', filters.category);
    if (filters.from) query = query.gte('expense_date', filters.from);
    if (filters.to) query = query.lte('expense_date', filters.to);
    const search = filters.search?.trim().replace(/[^A-Za-z0-9@._ -]/g, '');
    if (search) {
      query = query.or(
        `title.ilike.%${search}%,vendor.ilike.%${search}%,reference.ilike.%${search}%,notes.ilike.%${search}%`,
      );
    }

    const [listResult, allResult] = await Promise.all([
      query,
      this.supabase.client
        .from('expenses')
        .select('category, amount, expense_date')
        .limit(10000),
    ]);
    if (listResult.error) this.fail('load expenses', listResult.error);
    if (allResult.error) this.fail('load expense stats', allResult.error);

    const all = allResult.data ?? [];
    const monthPrefix = dhakaMonth(new Date());
    const byCategory = new Map<string, number>();
    for (const row of all) {
      const key = row.category || 'Other';
      byCategory.set(key, (byCategory.get(key) ?? 0) + (Number(row.amount) || 0));
    }

    return {
      data: (listResult.data ?? []).map((row: any) => this.shapeExpense(row)),
      pagination: {
        page: safePage,
        limit: safeLimit,
        total: listResult.count ?? 0,
        totalPages: listResult.count ? Math.ceil(listResult.count / safeLimit) : 0,
      },
      stats: {
        total: all.length,
        totalAmount: round(all.reduce((sum, row: any) => sum + (Number(row.amount) || 0), 0)),
        thisMonth: round(
          all
            .filter((row: any) => String(row.expense_date).startsWith(monthPrefix))
            .reduce((sum, row: any) => sum + (Number(row.amount) || 0), 0),
        ),
        byCategory: [...byCategory.entries()]
          .map(([category, amount]) => ({ category, amount: round(amount) }))
          .sort((a, b) => b.amount - a.amount),
      },
    };
  }

  async createExpense(dto: ExpenseInput, actorId: string) {
    const amount = round(Number(dto.amount));
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Expense amount must be greater than 0');
    }
    const { data, error } = await this.supabase.client
      .from('expenses')
      .insert({
        title: dto.title!.trim(),
        category: dto.category?.trim() || 'Other',
        amount,
        payment_method: dto.paymentMethod?.trim() || null,
        vendor: dto.vendor?.trim() || null,
        reference: dto.reference?.trim() || null,
        expense_date: dto.expenseDate || dhakaDate(new Date()),
        notes: dto.notes?.trim() || null,
        created_by: actorId,
      })
      .select()
      .single();
    if (error) this.fail('create expense', error);
    return this.shapeExpense(data);
  }

  async updateExpense(id: string, dto: ExpenseInput) {
    const updates: Record<string, unknown> = {};
    if (dto.title !== undefined) updates.title = dto.title.trim();
    if (dto.category !== undefined) updates.category = dto.category.trim() || 'Other';
    if (dto.amount !== undefined) {
      const amount = round(Number(dto.amount));
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new BadRequestException('Expense amount must be greater than 0');
      }
      updates.amount = amount;
    }
    if (dto.paymentMethod !== undefined) updates.payment_method = dto.paymentMethod?.trim() || null;
    if (dto.vendor !== undefined) updates.vendor = dto.vendor?.trim() || null;
    if (dto.reference !== undefined) updates.reference = dto.reference?.trim() || null;
    if (dto.expenseDate !== undefined) updates.expense_date = dto.expenseDate;
    if (dto.notes !== undefined) updates.notes = dto.notes?.trim() || null;
    if (Object.keys(updates).length === 0) {
      throw new BadRequestException('No fields provided to update');
    }
    updates.updated_at = new Date().toISOString();
    const { data, error } = await this.supabase.client
      .from('expenses')
      .update(updates)
      .eq('id', id)
      .select()
      .maybeSingle();
    if (error) this.fail('update expense', error);
    if (!data) throw new NotFoundException('Expense not found');
    return this.shapeExpense(data);
  }

  async removeExpense(id: string) {
    const { data, error } = await this.supabase.client
      .from('expenses')
      .delete()
      .eq('id', id)
      .select('id')
      .maybeSingle();
    if (error) this.fail('delete expense', error);
    if (!data) throw new NotFoundException('Expense not found');
    return { deleted: true, id };
  }

  // ---------------------------------------------------------------------------
  // Investments
  // ---------------------------------------------------------------------------

  private shapeInvestment(row: any) {
    return {
      ...row,
      amount: Number(row.amount) || 0,
      expected_return:
        row.expected_return === null || row.expected_return === undefined
          ? null
          : Number(row.expected_return),
    };
  }

  async listInvestments(filters: {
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
      .from('investments')
      .select('*', { count: 'exact' })
      .order('invested_at', { ascending: false })
      .order('created_at', { ascending: false })
      .range(from, to);
    if (filters.status && ['active', 'returned', 'withdrawn'].includes(filters.status)) {
      query = query.eq('status', filters.status);
    }
    if (filters.type && ['capital', 'equity', 'loan', 'other'].includes(filters.type)) {
      query = query.eq('investment_type', filters.type);
    }
    const search = filters.search?.trim().replace(/[^A-Za-z0-9@._ -]/g, '');
    if (search) query = query.or(`investor_name.ilike.%${search}%,notes.ilike.%${search}%`);

    const [listResult, allResult] = await Promise.all([
      query,
      this.supabase.client
        .from('investments')
        .select('amount, status, investment_type, investor_name, expected_return')
        .limit(5000),
    ]);
    if (listResult.error) this.fail('load investments', listResult.error);
    if (allResult.error) this.fail('load investment stats', allResult.error);

    const all = allResult.data ?? [];
    const byType = new Map<string, number>();
    for (const row of all) {
      const key = row.investment_type || 'other';
      byType.set(key, (byType.get(key) ?? 0) + (Number(row.amount) || 0));
    }
    const investors = new Set(all.map((row: any) => (row.investor_name || '').toLowerCase()).filter(Boolean));

    return {
      data: (listResult.data ?? []).map((row: any) => this.shapeInvestment(row)),
      pagination: {
        page: safePage,
        limit: safeLimit,
        total: listResult.count ?? 0,
        totalPages: listResult.count ? Math.ceil(listResult.count / safeLimit) : 0,
      },
      stats: {
        total: all.length,
        totalInvested: round(all.reduce((sum, row: any) => sum + (Number(row.amount) || 0), 0)),
        activeInvested: round(
          all
            .filter((row: any) => row.status === 'active')
            .reduce((sum, row: any) => sum + (Number(row.amount) || 0), 0),
        ),
        returnedAmount: round(
          all
            .filter((row: any) => row.status === 'returned')
            .reduce((sum, row: any) => sum + (Number(row.amount) || 0), 0),
        ),
        withdrawnAmount: round(
          all
            .filter((row: any) => row.status === 'withdrawn')
            .reduce((sum, row: any) => sum + (Number(row.amount) || 0), 0),
        ),
        investors: investors.size,
        byType: [...byType.entries()]
          .map(([type, amount]) => ({ type, amount: round(amount) }))
          .sort((a, b) => b.amount - a.amount),
      },
    };
  }

  async createInvestment(dto: InvestmentInput, actorId: string) {
    const amount = round(Number(dto.amount));
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Investment amount must be greater than 0');
    }
    const { data, error } = await this.supabase.client
      .from('investments')
      .insert({
        investor_name: dto.investorName!.trim(),
        amount,
        investment_type: dto.investmentType ?? 'capital',
        status: dto.status ?? 'active',
        expected_return:
          dto.expectedReturn === undefined || dto.expectedReturn === null
            ? null
            : round(Number(dto.expectedReturn)),
        invested_at: dto.investedAt || dhakaDate(new Date()),
        notes: dto.notes?.trim() || null,
        created_by: actorId,
      })
      .select()
      .single();
    if (error) this.fail('create investment', error);
    return this.shapeInvestment(data);
  }

  async updateInvestment(id: string, dto: InvestmentInput) {
    const updates: Record<string, unknown> = {};
    if (dto.investorName !== undefined) updates.investor_name = dto.investorName.trim();
    if (dto.amount !== undefined) {
      const amount = round(Number(dto.amount));
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new BadRequestException('Investment amount must be greater than 0');
      }
      updates.amount = amount;
    }
    if (dto.investmentType !== undefined) updates.investment_type = dto.investmentType;
    if (dto.status !== undefined) updates.status = dto.status;
    if (dto.expectedReturn !== undefined) {
      updates.expected_return =
        dto.expectedReturn === null ? null : round(Number(dto.expectedReturn));
    }
    if (dto.investedAt !== undefined) updates.invested_at = dto.investedAt;
    if (dto.notes !== undefined) updates.notes = dto.notes?.trim() || null;
    if (Object.keys(updates).length === 0) {
      throw new BadRequestException('No fields provided to update');
    }
    updates.updated_at = new Date().toISOString();
    const { data, error } = await this.supabase.client
      .from('investments')
      .update(updates)
      .eq('id', id)
      .select()
      .maybeSingle();
    if (error) this.fail('update investment', error);
    if (!data) throw new NotFoundException('Investment not found');
    return this.shapeInvestment(data);
  }

  async removeInvestment(id: string) {
    const { data, error } = await this.supabase.client
      .from('investments')
      .delete()
      .eq('id', id)
      .select('id')
      .maybeSingle();
    if (error) this.fail('delete investment', error);
    if (!data) throw new NotFoundException('Investment not found');
    return { deleted: true, id };
  }

  // ---------------------------------------------------------------------------
  // Profit & loss
  // ---------------------------------------------------------------------------

  async profitLoss(from?: string, to?: string) {
    const { start, end } = parseDateRange(from, to, 30);
    const startIso = start.toISOString();
    const endIso = end.toISOString();
    const startDate = dhakaDate(start);
    const endDate = dhakaDate(end);

    // A sale counts on the Bangladesh day it was delivered, so the summary,
    // the daily chart and the expense days all use the same calendar.
    const delivered = await fetchDeliveredOrders(
      this.supabase.client as any,
      'id, order_number, amount, cost_price, game_id, package_id, created_at, completed_at',
      startIso,
      endIso,
    );
    if (delivered.error) this.fail('load delivered orders', delivered.error);
    const orders = delivered.rows;

    const { data: expenseRows, error: expenseError } = await this.supabase.client
      .from('expenses')
      .select('id, title, category, amount, expense_date')
      .gte('expense_date', startDate)
      .lte('expense_date', endDate);
    if (expenseError) this.fail('load expenses', expenseError);

    const gameTotals = new Map<string, { orders: number; revenue: number; cogs: number; profit: number }>();
    const dayTotals = new Map<
      string,
      { revenue: number; cogs: number; profit: number; expenses: number }
    >();
    let revenue = 0;
    let cogs = 0;
    let profit = 0;
    let uncostedOrders = 0;

    for (const order of orders) {
      const amount = Number(order.amount) || 0;
      const cost =
        order.cost_price === null || order.cost_price === undefined ? null : Number(order.cost_price) || 0;
      // Unknown cost: no profit is counted (never the whole price as profit).
      const orderProfit = cost === null ? 0 : amount - cost;
      if (cost === null) uncostedOrders += 1;
      revenue += amount;
      cogs += cost ?? 0;
      profit += orderProfit;

      const soldAt = saleInstant(order);
      const day = soldAt ? dhakaDate(soldAt) : 'unknown';
      const dayRow = dayTotals.get(day) ?? { revenue: 0, cogs: 0, profit: 0, expenses: 0 };
      dayRow.revenue += amount;
      dayRow.cogs += cost ?? 0;
      dayRow.profit += orderProfit;
      dayTotals.set(day, dayRow);

      if (order.game_id) {
        const gameRow = gameTotals.get(order.game_id) ?? { orders: 0, revenue: 0, cogs: 0, profit: 0 };
        gameRow.orders += 1;
        gameRow.revenue += amount;
        gameRow.cogs += cost ?? 0;
        gameRow.profit += orderProfit;
        gameTotals.set(order.game_id, gameRow);
      }
    }

    let expenses = 0;
    const expenseByCategory = new Map<string, number>();
    for (const row of expenseRows ?? []) {
      const amount = Number(row.amount) || 0;
      expenses += amount;
      const category = row.category || 'Other';
      expenseByCategory.set(category, (expenseByCategory.get(category) ?? 0) + amount);
      const day = String(row.expense_date).slice(0, 10);
      const dayRow = dayTotals.get(day) ?? { revenue: 0, cogs: 0, profit: 0, expenses: 0 };
      dayRow.expenses += amount;
      dayTotals.set(day, dayRow);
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

    const netProfit = round(profit - expenses);
    const summary = {
      deliveredOrders: orders.length,
      revenue: round(revenue),
      cogs: round(cogs),
      grossProfit: round(profit),
      grossMargin: revenue > 0 ? round((profit / revenue) * 100) : 0,
      expenses: round(expenses),
      netProfit,
      netMargin: revenue > 0 ? round((netProfit / revenue) * 100) : 0,
      averageOrderValue: orders.length ? round(revenue / orders.length) : 0,
      uncostedOrders,
    };

    const series = [...dayTotals.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, row]) => ({
        date,
        revenue: round(row.revenue),
        cogs: round(row.cogs),
        grossProfit: round(row.profit),
        expenses: round(row.expenses),
        netProfit: round(row.profit - row.expenses),
      }));

    return {
      range: { from: startIso, to: endIso, fromDate: startDate, toDate: endDate },
      summary,
      series,
      expenseBreakdown: [...expenseByCategory.entries()]
        .map(([category, amount]) => ({ category, amount: round(amount) }))
        .sort((a, b) => b.amount - a.amount),
      byGame: [...gameTotals.entries()]
        .map(([gameId, row]) => ({
          gameId,
          gameName: gameNames.get(gameId) ?? 'Unknown game',
          orders: row.orders,
          revenue: round(row.revenue),
          cogs: round(row.cogs),
          profit: round(row.profit),
          margin: row.revenue > 0 ? round((row.profit / row.revenue) * 100) : 0,
        }))
        .sort((a, b) => b.revenue - a.revenue),
    };
  }
}
