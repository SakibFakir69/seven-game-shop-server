import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';

import { SupabaseService } from '../supabase/supabase.service.js';

function round(value: number) {
  return Math.round(value * 100) / 100;
}

function relation<T = any>(value: unknown): T | null {
  if (Array.isArray(value)) return (value[0] as T) ?? null;
  return (value as T) ?? null;
}

function isoDate(date: Date) {
  return date.toISOString().slice(0, 10);
}

function parseDateRange(from?: string, to?: string, fallbackDays = 30) {
  const now = new Date();
  const start = from ? new Date(from) : new Date(now.getTime() - fallbackDays * 24 * 60 * 60 * 1000);
  const end = to ? new Date(to) : now;
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new BadRequestException('Invalid date range');
  }
  if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) start.setUTCHours(0, 0, 0, 0);
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) end.setUTCHours(23, 59, 59, 999);
  if (start.getTime() > end.getTime()) throw new BadRequestException('`from` must be before `to`');
  return { start, end };
}

export interface PurchasePaymentInput {
  amount: number;
  note?: string;
  paymentMethod?: string;
}

export interface CreatePurchaseInput {
  packageId?: string;
  supplier?: string;
  reference?: string;
  note?: string;
  quantity: number;
  unitCost: number;
  amountPaid?: number;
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
    const pkg = relation(row.packages);
    const game = pkg ? relation(pkg.games) : null;
    const quantity = Number(row.quantity) || 0;
    const unitCost = Number(row.unit_cost) || 0;
    const total = round(quantity * unitCost);
    const paid = round(Math.min(Math.max(Number(row.amount_paid) || 0, 0), total));
    const balance = round(Math.max(total - paid, 0));
    const paymentStatus = balance <= 0.009 ? 'paid' : paid > 0 ? 'partial' : 'unpaid';
    return {
      ...row,
      unit_cost: unitCost,
      quantity,
      quantity_remaining: Number(row.quantity_remaining) || 0,
      total_amount: total,
      amount_paid: paid,
      balance,
      payment_status: paymentStatus,
      package_name: pkg?.name ?? null,
      package_company: null,
      game_id: row.game_id ?? pkg?.game_id ?? null,
      game_name: game?.name ?? null,
    };
  }

  private async fetchAllBatches() {
    const { data, error } = await this.supabase.client
      .from('pin_batches')
      .select('*, packages(id, name, game_id, games(id, name))')
      .order('purchased_at', { ascending: false })
      .limit(5000);
    if (error) this.fail('load purchases', error);
    return (data ?? []).map((row: any) => this.shapePurchase(row));
  }

  async listPurchases(filters: {
    search?: string;
    supplier?: string;
    packageId?: string;
    status?: string;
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

    const all = await this.fetchAllBatches();
    const now = Date.now();
    const stats = {
      totalPurchases: all.length,
      totalAmount: round(all.reduce((sum, row) => sum + row.total_amount, 0)),
      totalPaid: round(all.reduce((sum, row) => sum + row.amount_paid, 0)),
      totalBalance: round(all.reduce((sum, row) => sum + row.balance, 0)),
      unpaidCount: all.filter((row) => row.payment_status === 'unpaid').length,
      partialCount: all.filter((row) => row.payment_status === 'partial').length,
      paidCount: all.filter((row) => row.payment_status === 'paid').length,
      overdueCount: all.filter(
        (row) => row.balance > 0.009 && now - new Date(row.purchased_at).getTime() > 30 * 24 * 60 * 60 * 1000,
      ).length,
    };

    let rows = all;
    if (filters.packageId) rows = rows.filter((row) => row.package_id === filters.packageId);
    if (filters.supplier) {
      const supplier = filters.supplier.toLowerCase();
      rows = rows.filter((row) => (row.supplier || '').toLowerCase().includes(supplier));
    }
    if (filters.status && ['unpaid', 'partial', 'paid'].includes(filters.status)) {
      rows = rows.filter((row) => row.payment_status === filters.status);
    }
    if (filters.from) rows = rows.filter((row) => row.purchased_at >= filters.from!);
    if (filters.to) rows = rows.filter((row) => row.purchased_at <= filters.to!);
    const search = filters.search?.trim().toLowerCase().replace(/[^a-z0-9@._ -]/gi, '');
    if (search) {
      rows = rows.filter((row) =>
        [row.supplier, row.reference, row.note, row.package_name, row.game_name]
          .filter(Boolean)
          .some((value: string) => String(value).toLowerCase().includes(search)),
      );
    }

    const total = rows.length;
    const data = rows.slice((safePage - 1) * safeLimit, (safePage - 1) * safeLimit + safeLimit);
    return {
      data,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: total ? Math.ceil(total / safeLimit) : 0,
      },
      stats,
    };
  }

  async createPurchase(dto: CreatePurchaseInput, actorId: string) {
    const quantity = Math.trunc(Number(dto.quantity));
    const unitCost = round(Number(dto.unitCost));
    if (!Number.isFinite(quantity) || quantity < 1 || quantity > 500) {
      throw new BadRequestException('Quantity must be between 1 and 500');
    }
    if (!Number.isFinite(unitCost) || unitCost < 0) {
      throw new BadRequestException('Unit cost must be zero or greater');
    }
    const total = round(quantity * unitCost);
    const paidRaw = dto.amountPaid === undefined ? 0 : round(Number(dto.amountPaid));
    if (!Number.isFinite(paidRaw) || paidRaw < 0) {
      throw new BadRequestException('Amount paid must be zero or greater');
    }
    const amountPaid = round(Math.min(paidRaw, total));

    let gameId: string | null = null;
    if (dto.packageId) {
      const { data: pkg, error: pkgError } = await this.supabase.client
        .from('packages')
        .select('id, game_id')
        .eq('id', dto.packageId)
        .maybeSingle();
      if (pkgError) this.fail('load package', pkgError);
      if (!pkg) throw new BadRequestException('Selected package does not exist');
      gameId = pkg.game_id ?? null;
    }

    let purchasedAt = new Date().toISOString();
    if (dto.purchasedAt) {
      const parsed = new Date(dto.purchasedAt);
      if (Number.isNaN(parsed.getTime())) {
        throw new BadRequestException('Invalid purchase date');
      }
      purchasedAt = parsed.toISOString();
    }

    const { data: batch, error } = await this.supabase.client
      .from('pin_batches')
      .insert({
        package_id: dto.packageId ?? null,
        game_id: gameId,
        supplier: dto.supplier?.trim() || null,
        reference: dto.reference?.trim() || null,
        note: dto.note?.trim() || null,
        amount: null,
        unit_cost: unitCost,
        quantity,
        quantity_remaining: quantity,
        amount_paid: amountPaid,
        purchased_at: purchasedAt,
        created_by: actorId,
      })
      .select('*, packages(id, name, game_id, games(id, name))')
      .single();
    if (error) this.fail('create purchase', error);

    const short = String(batch.id).replace(/-/g, '').slice(0, 8).toUpperCase();
    const pinRows = Array.from({ length: quantity }, (_, index) => ({
      batch_id: batch.id,
      package_id: dto.packageId ?? null,
      amount: null,
      code: `PIN-PUR-${short}-${String(index + 1).padStart(3, '0')}`,
      cost: unitCost,
      status: 'available',
    }));
    const { error: pinsError } = await this.supabase.client.from('pins').insert(pinRows);
    if (pinsError) {
      await this.supabase.client.from('pin_batches').delete().eq('id', batch.id);
      this.fail('create purchase stock', pinsError);
    }

    return this.shapePurchase(batch);
  }

  async recordPurchasePayment(id: string, dto: PurchasePaymentInput) {
    const { data: raw, error } = await this.supabase.client
      .from('pin_batches')
      .select('*, packages(id, name, game_id, games(id, name))')
      .eq('id', id)
      .maybeSingle();
    if (error) this.fail('load purchase', error);
    if (!raw) throw new NotFoundException('Purchase not found');

    const purchase = this.shapePurchase(raw);
    if (purchase.balance <= 0.009) {
      throw new BadRequestException('This purchase is already fully paid');
    }
    const amount = round(Number(dto.amount));
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Payment amount must be greater than 0');
    }
    if (amount > purchase.balance + 0.009) {
      throw new BadRequestException(`Payment exceeds the outstanding balance (${purchase.balance})`);
    }

    const noteSuffix = dto.note?.trim()
      ? ` | payment ${isoDate(new Date())}: ${amount}${dto.paymentMethod ? ` (${dto.paymentMethod})` : ''} - ${dto.note.trim()}`
      : '';

    const { data, error: updateError } = await this.supabase.client
      .from('pin_batches')
      .update({
        amount_paid: round(purchase.amount_paid + amount),
        note: raw.note ? `${raw.note}${noteSuffix}` : noteSuffix ? noteSuffix.replace(/^ \| /, '') : raw.note,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select('*, packages(id, name, game_id, games(id, name))')
      .single();
    if (updateError) this.fail('record purchase payment', updateError);
    return this.shapePurchase(data);
  }

  async supplierBalance() {
    const all = await this.fetchAllBatches();
    const bySupplier = new Map<
      string,
      {
        supplier: string;
        purchases: number;
        totalAmount: number;
        totalPaid: number;
        balance: number;
        lastPurchaseAt: string | null;
      }
    >();

    for (const row of all) {
      const name = row.supplier?.trim() || 'Unassigned supplier';
      const entry =
        bySupplier.get(name) ?? {
          supplier: name,
          purchases: 0,
          totalAmount: 0,
          totalPaid: 0,
          balance: 0,
          lastPurchaseAt: null,
        };
      entry.purchases += 1;
      entry.totalAmount += row.total_amount;
      entry.totalPaid += row.amount_paid;
      entry.balance += row.balance;
      if (!entry.lastPurchaseAt || row.purchased_at > entry.lastPurchaseAt) {
        entry.lastPurchaseAt = row.purchased_at;
      }
      bySupplier.set(name, entry);
    }

    const data = [...bySupplier.values()]
      .map((row) => ({
        ...row,
        totalAmount: round(row.totalAmount),
        totalPaid: round(row.totalPaid),
        balance: round(row.balance),
      }))
      .sort((a, b) => b.balance - a.balance);

    return {
      data,
      totals: {
        suppliers: data.length,
        outstandingSuppliers: data.filter((row) => row.balance > 0.009).length,
        totalAmount: round(data.reduce((sum, row) => sum + row.totalAmount, 0)),
        totalPaid: round(data.reduce((sum, row) => sum + row.totalPaid, 0)),
        totalBalance: round(data.reduce((sum, row) => sum + row.balance, 0)),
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
    const now = new Date();
    const monthPrefix = isoDate(now).slice(0, 7);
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
        expense_date: dto.expenseDate || isoDate(new Date()),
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
        invested_at: dto.investedAt || isoDate(new Date()),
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
    const startDate = isoDate(start);
    const endDate = isoDate(end);

    const orders: any[] = [];
    const pageSize = 1000;
    for (let page = 0; page < 100; page += 1) {
      const { data, error } = await this.supabase.client
        .from('orders')
        .select('id, order_number, amount, cost_price, game_id, package_id, created_at, completed_at')
        .eq('status', 'delivered')
        .gte('created_at', startIso)
        .lte('created_at', endIso)
        .order('created_at', { ascending: true })
        .range(page * pageSize, page * pageSize + pageSize - 1);
      if (error) this.fail('load delivered orders', error);
      orders.push(...(data ?? []));
      if (!data || data.length < pageSize) break;
    }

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
      const orderProfit = cost === null ? amount : amount - cost;
      if (cost === null) uncostedOrders += 1;
      revenue += amount;
      cogs += cost ?? 0;
      profit += orderProfit;

      const day = String(order.completed_at ?? order.created_at ?? '').slice(0, 10) || 'unknown';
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
