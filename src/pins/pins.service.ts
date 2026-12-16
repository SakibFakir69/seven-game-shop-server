import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';

import { SupabaseService } from '../supabase/supabase.service.js';
import { CreatePinDto } from './dto/create-pin.dto.js';

export interface PinListFilters {
  status?: string;
  amount?: number;
  search?: string;
  page?: number;
  limit?: number;
}

export interface PinBatchListFilters {
  page?: number;
  limit?: number;
}

const PIN_STATUSES = ['available', 'sold', 'void'] as const;

@Injectable()
export class PinsService {
  private readonly logger = new Logger(PinsService.name);

  constructor(private readonly supabase: SupabaseService) {}

  private fail(action: string, error: unknown): never {
    const message =
      typeof error === 'object' && error && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    this.logger.error(`${action} failed: ${message}`);
    throw new InternalServerErrorException('Unable to process PIN inventory');
  }

  private paging(page?: number, limit?: number) {
    const safeLimit = Number.isFinite(limit)
      ? Math.min(Math.max(Math.trunc(limit!), 1), 100)
      : 20;
    const safePage = Number.isFinite(page)
      ? Math.max(Math.trunc(page!), 1)
      : 1;
    const from = (safePage - 1) * safeLimit;
    return { safePage, safeLimit, from, to: from + safeLimit - 1 };
  }

  private round(value: number) {
    return Math.round(value * 100) / 100;
  }

  /** Public shape of a PIN purchase. Legacy columns stay internal. */
  private mapBatch(row: any) {
    return {
      id: row.id,
      amount: row.amount === null || row.amount === undefined ? null : Number(row.amount),
      buyPrice: Number(row.unit_cost),
      quantity: row.quantity,
      quantityRemaining: row.quantity_remaining,
      purchasedAt: row.purchased_at,
      createdAt: row.created_at,
    };
  }

  /** Public shape of one PIN: amount, buy price and status only. */
  private mapPin(row: any) {
    return {
      id: row.id,
      amount: row.amount === null || row.amount === undefined ? null : Number(row.amount),
      buyPrice: Number(row.cost),
      status: row.status,
      orderId: row.order_id ?? null,
      soldAt: row.sold_at ?? null,
      createdAt: row.created_at,
      ...(row.orders ? { order: row.orders } : {}),
      ...(row.pin_batches
        ? {
            batch: {
              amount:
                row.pin_batches.amount === null || row.pin_batches.amount === undefined
                  ? null
                  : Number(row.pin_batches.amount),
              buyPrice: Number(row.pin_batches.unit_cost),
              purchasedAt: row.pin_batches.purchased_at,
            },
          }
        : {}),
    };
  }

  /**
   * Internal reference code. Admins never type codes, but keeping one per PIN
   * preserves the "exactly which unit was sold" audit trail and satisfies the
   * existing unique index.
   */
  private pinCode(batchId: string, amount: number, index: number): string {
    const amountLabel = Number.isInteger(amount)
      ? String(amount)
      : amount.toFixed(2).replace('.', '');
    const short = batchId.replace(/-/g, '').slice(0, 8).toUpperCase();
    return `PIN-${amountLabel}-${short}-${String(index + 1).padStart(3, '0')}`;
  }

  /**
   * Record a PIN purchase.
   *
   * Only the face value and buy price are required:
   *   { amount: 400, buyPrice: 780 }
   *
   * A batch of one PIN is created (or `quantity` identical PINs), each with its
   * own cost so profit always uses the real purchase price.
   */
  async createBatch(dto: CreatePinDto, adminId: string) {
    const quantity = dto.quantity ?? 1;

    const { data: batch, error: batchError } = await this.supabase.client
      .from('pin_batches')
      .insert({
        package_id: null,
        game_id: null,
        amount: dto.amount,
        unit_cost: dto.buyPrice,
        quantity,
        quantity_remaining: quantity,
        purchased_at: new Date().toISOString(),
        created_by: adminId,
      })
      .select()
      .single();

    if (batchError || !batch) {
      this.fail('Create PIN batch', batchError ?? 'No data returned');
    }

    const rows = Array.from({ length: quantity }, (_, index) => ({
      batch_id: batch.id,
      package_id: null,
      amount: dto.amount,
      code: this.pinCode(batch.id, dto.amount, index),
      cost: dto.buyPrice,
      status: 'available',
    }));

    const { error: pinsError } = await this.supabase.client
      .from('pins')
      .insert(rows);

    if (pinsError) {
      // Compensate: never leave a batch without its PINs.
      await this.supabase.client
        .from('pin_batches')
        .delete()
        .eq('id', batch.id);

      if (pinsError.code === '23505') {
        throw new ConflictException('PIN stock reference already exists');
      }
      this.fail('Create PINs', pinsError);
    }

    return {
      ...this.mapBatch(batch),
      pinsStored: quantity,
    };
  }

  async listBatches(filters: PinBatchListFilters = {}) {
    const { safePage, safeLimit, from, to } = this.paging(
      filters.page,
      filters.limit,
    );

    const { data, error, count } = await this.supabase.client
      .from('pin_batches')
      .select('*', { count: 'exact' })
      .order('purchased_at', { ascending: false })
      .range(from, to);

    if (error) this.fail('List PIN batches', error);

    return {
      data: (data ?? []).map((row) => this.mapBatch(row)),
      pagination: {
        page: safePage,
        limit: safeLimit,
        total: count ?? 0,
        totalPages: count ? Math.ceil(count / safeLimit) : 0,
      },
    };
  }

  async getBatch(id: string) {
    const { data, error } = await this.supabase.client
      .from('pin_batches')
      .select('*, pins(*)')
      .eq('id', id)
      .maybeSingle();

    if (error) this.fail('Fetch PIN batch', error);
    if (!data) throw new NotFoundException('PIN batch not found');

    const pins = Array.isArray((data as any).pins)
      ? [...(data as any).pins]
          .sort((a, b) => String(a.code).localeCompare(String(b.code)))
          .map((pin) => this.mapPin(pin))
      : [];

    return { ...this.mapBatch(data), pins };
  }

  async removeBatch(id: string) {
    const { data: batch, error } = await this.supabase.client
      .from('pin_batches')
      .select('id')
      .eq('id', id)
      .maybeSingle();

    if (error) this.fail('Fetch PIN batch', error);
    if (!batch) throw new NotFoundException('PIN batch not found');

    const { count, error: soldError } = await this.supabase.client
      .from('pins')
      .select('id', { count: 'exact', head: true })
      .eq('batch_id', id)
      .eq('status', 'sold');

    if (soldError) this.fail('Check sold PINs', soldError);
    if ((count ?? 0) > 0) {
      throw new ConflictException(
        'This batch has sold PINs and cannot be deleted',
      );
    }

    const { error: deleteError } = await this.supabase.client
      .from('pin_batches')
      .delete()
      .eq('id', id);

    if (deleteError) this.fail('Delete PIN batch', deleteError);
    return { message: 'PIN batch deleted successfully' };
  }

  async listPins(filters: PinListFilters = {}) {
    const { safePage, safeLimit, from, to } = this.paging(
      filters.page,
      filters.limit,
    );

    let query = this.supabase.client
      .from('pins')
      .select(
        '*, orders!pins_order_id_fkey(order_number, status, player_id), pin_batches(amount, unit_cost, purchased_at)',
        { count: 'exact' },
      )
      .order('created_at', { ascending: false })
      .range(from, to);

    if (filters.amount !== undefined) {
      query = query.eq('amount', filters.amount);
    }

    if (filters.status) {
      if (!PIN_STATUSES.includes(filters.status as any)) {
        throw new BadRequestException('Invalid PIN status filter');
      }
      query = query.eq('status', filters.status);
    }

    const search = filters.search?.trim().replace(/[^A-Za-z0-9._:-]/g, '');
    if (search) query = query.ilike('code', `%${search}%`);

    const { data, error, count } = await query;
    if (error) this.fail('List PINs', error);

    return {
      data: (data ?? []).map((row) => this.mapPin(row)),
      pagination: {
        page: safePage,
        limit: safeLimit,
        total: count ?? 0,
        totalPages: count ? Math.ceil(count / safeLimit) : 0,
      },
    };
  }

  async getPin(id: string) {
    const { data, error } = await this.supabase.client
      .from('pins')
      .select(
        '*, orders!pins_order_id_fkey(order_number, status, player_id), pin_batches(amount, unit_cost, purchased_at)',
      )
      .eq('id', id)
      .maybeSingle();

    if (error) this.fail('Fetch PIN', error);
    if (!data) throw new NotFoundException('PIN not found');
    return this.mapPin(data);
  }

  /**
   * Remove an unused PIN from availability. A sold PIN can never be voided,
   * because the customer already received the top-up.
   */
  async voidPin(id: string) {
    const { data: pin, error: pinError } = await this.supabase.client
      .from('pins')
      .select('id, status, batch_id')
      .eq('id', id)
      .maybeSingle();

    if (pinError) this.fail('Fetch PIN', pinError);
    if (!pin) throw new NotFoundException('PIN not found');

    if (pin.status !== 'available') {
      throw new ConflictException(
        pin.status === 'sold'
          ? 'A sold PIN cannot be voided'
          : 'This PIN is already void',
      );
    }

    const { data, error } = await this.supabase.client
      .from('pins')
      .update({ status: 'void' })
      .eq('id', id)
      .eq('status', 'available')
      .select()
      .maybeSingle();

    if (error) this.fail('Void PIN', error);
    if (!data) throw new ConflictException('PIN is no longer available');

    const { data: batch, error: batchError } = await this.supabase.client
      .from('pin_batches')
      .select('quantity_remaining')
      .eq('id', pin.batch_id)
      .maybeSingle();

    if (batchError) this.fail('Fetch PIN batch', batchError);

    if (batch) {
      const { error: updateError } = await this.supabase.client
        .from('pin_batches')
        .update({
          quantity_remaining: Math.max(
            Number(batch.quantity_remaining) - 1,
            0,
          ),
          updated_at: new Date().toISOString(),
        })
        .eq('id', pin.batch_id);

      if (updateError) this.fail('Update PIN batch', updateError);
    }

    return this.mapPin(data);
  }

  /** Stock value and availability per PIN amount, for the admin dashboard. */
  async summary() {
    const available = await this.fetchAvailablePins();

    const statusCounts = await Promise.all(
      PIN_STATUSES.map(async (status) => {
        const { count, error } = await this.supabase.client
          .from('pins')
          .select('id', { count: 'exact', head: true })
          .eq('status', status);

        if (error) this.fail('Count PINs', error);
        return [status, count ?? 0] as const;
      }),
    );

    const counts = Object.fromEntries(statusCounts) as Record<
      string,
      number
    >;

    let stockValue = 0;
    const byAmountMap = new Map<
      string,
      { amount: number | null; availablePins: number; stockValue: number }
    >();

    for (const pin of available) {
      const cost = Number(pin.cost) || 0;
      const amount =
        pin.amount === null || pin.amount === undefined
          ? null
          : Number(pin.amount) || 0;
      stockValue += cost;

      const key = amount === null ? 'null' : String(amount);
      const current = byAmountMap.get(key) ?? {
        amount,
        availablePins: 0,
        stockValue: 0,
      };
      current.availablePins += 1;
      current.stockValue += cost;
      byAmountMap.set(key, current);
    }

    const byAmount = [...byAmountMap.values()]
      .map((entry) => ({
        amount: entry.amount,
        availablePins: entry.availablePins,
        stockValue: this.round(entry.stockValue),
      }))
      .sort((a, b) => (b.amount ?? 0) - (a.amount ?? 0));

    return {
      totals: {
        availablePins: counts.available ?? 0,
        soldPins: counts.sold ?? 0,
        voidedPins: counts.void ?? 0,
        stockValue: this.round(stockValue),
      },
      byAmount,
    };
  }

  private async fetchAvailablePins() {
    const pageSize = 1000;
    const rows: {
      amount: number | string | null;
      cost: number | string;
    }[] = [];

    for (let page = 0; page < 100; page += 1) {
      const { data, error } = await this.supabase.client
        .from('pins')
        .select('amount, cost')
        .eq('status', 'available')
        .order('created_at', { ascending: true })
        .range(page * pageSize, page * pageSize + pageSize - 1);

      if (error) this.fail('Fetch PIN inventory', error);
      rows.push(...((data ?? []) as any[]));
      if (!data || data.length < pageSize) break;
    }

    return rows;
  }
}
