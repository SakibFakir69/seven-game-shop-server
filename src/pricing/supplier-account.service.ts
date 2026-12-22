import {
  BadGatewayException,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';

import { SupabaseService } from '../supabase/supabase.service.js';
import {
  RechargeGamesApiError,
  RechargeGamesClient,
  type RechargeGamesOrder,
} from './rechargegames.client.js';
import { SUPPLIER_SUBMITTING } from './supplier-orders.service.js';

export type SupplierIssueKind =
  | 'supplier_delivered'
  | 'supplier_failed'
  | 'supplier_pending'
  | 'supplier_partial'
  | 'not_linked'
  | 'not_in_shop'
  | 'not_at_supplier'
  | 'submit_unknown';

const ISSUE_TEXT: Record<SupplierIssueKind, string> = {
  supplier_delivered:
    'The supplier delivered this order but the shop does not show it as delivered.',
  supplier_failed:
    'The supplier failed this order but the shop does not show it as failed.',
  supplier_pending:
    'The shop closed this order while the supplier is still working on it.',
  supplier_partial: 'The supplier delivered only part of this order.',
  not_linked:
    'The supplier has an order for this shop order that the shop does not know about.',
  not_in_shop: 'The supplier has an order that matches no shop order.',
  not_at_supplier:
    'The shop has a supplier order ID that the supplier does not know.',
  submit_unknown:
    'The top-up was sent but no answer came back, and the supplier has no matching order.',
};

export interface ShopOrder {
  id: string;
  order_number: string;
  status: string;
  supplier_order_id: string | null;
  supplier_order_ids: string[] | null;
  supplier_status: string | null;
  supplier_failed_parts: number | null;
  supplier_attempt: number | null;
  updated_at?: string | null;
}

const SHOP_COLUMNS =
  'id, order_number, status, supplier_order_id, supplier_order_ids, supplier_status, supplier_failed_parts, supplier_attempt, updated_at';

const WALLET_CACHE_MS = 60_000;
const MAX_ORDERS = 500;
const LOOKUP_SIZE = 100;
const SUBMIT_GRACE_MS = 2 * 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function chunks<T>(items: T[]): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += LOOKUP_SIZE) {
    result.push(items.slice(i, i + LOOKUP_SIZE));
  }
  return result;
}

/** The supplier uses Unix seconds in some places and text in others. */
function toIso(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(Math.round(value * 1000)).toISOString();
  }
  return typeof value === 'string' && value ? value : null;
}

function statusOf(order: RechargeGamesOrder): string {
  return String(order.status ?? 'pending').toLowerCase();
}

function linkedIds(order: ShopOrder): string[] {
  const ids = Array.isArray(order.supplier_order_ids)
    ? order.supplier_order_ids.map(String)
    : [];
  return ids.length > 0
    ? ids
    : order.supplier_order_id
      ? [order.supplier_order_id]
      : [];
}

/** `<number>`, `<number>-R2` for a retry, plus `-1`, `-2`… for each part. */
function possibleOrderNumbers(ref: unknown): string[] {
  const text = String(ref ?? '').trim();
  if (!text) return [];
  const withoutPart = text.replace(/-\d+$/, '');
  return [
    ...new Set(
      [text, withoutPart].flatMap((value) => [
        value,
        value.replace(/-R\d+$/, ''),
      ]),
    ),
  ];
}

function brief(order: ShopOrder | undefined) {
  return order
    ? {
        id: order.id,
        order_number: order.order_number,
        status: order.status,
      }
    : null;
}

export interface SpendMonth {
  month: string;
  orders: number;
  delivered: number;
  failed: number;
  cost_usdt: number;
  cost_bdt: number;
  revenue_bdt: number;
  profit_bdt: number;
}

const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

/** `YYYY-MM` in Bangladesh time. */
export function dhakaMonth(value: string | Date): string {
  const time = new Date(value).getTime() + DHAKA_OFFSET_MS;
  return new Date(time).toISOString().slice(0, 7);
}

function emptyMonth(month: string): SpendMonth {
  return {
    month,
    orders: 0,
    delivered: 0,
    failed: 0,
    cost_usdt: 0,
    cost_bdt: 0,
    revenue_bdt: 0,
    profit_bdt: 0,
  };
}

function money(value: number, places = 2): number {
  const factor = 10 ** places;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/** Supplier orders per month. Cost and revenue count delivered orders only. */
export function summariseSpend(rows: any[], months: string[]): SpendMonth[] {
  const byMonth = new Map(months.map((m) => [m, emptyMonth(m)]));
  for (const row of rows) {
    const at = row.supplier_submitted_at ?? row.created_at;
    if (!at) continue;
    const entry = byMonth.get(dhakaMonth(at));
    if (!entry) continue;
    entry.orders += 1;
    if (row.status === 'delivered') {
      entry.delivered += 1;
      const snapshot =
        row.pricing_snapshot && typeof row.pricing_snapshot === 'object'
          ? row.pricing_snapshot
          : {};
      const quantity = Number(row.quantity) || Number(snapshot.quantity) || 1;
      const unitUsdt = Number(snapshot.supplierPrice);
      if (Number.isFinite(unitUsdt)) entry.cost_usdt += unitUsdt * quantity;
      const cost = Number(row.cost_price) || 0;
      const revenue = Number(row.amount) || 0;
      entry.cost_bdt += cost;
      entry.revenue_bdt += revenue;
      entry.profit_bdt += revenue - cost;
    } else if (row.status === 'failed' || row.supplier_status === 'failed') {
      entry.failed += 1;
    }
  }
  return months.map((m) => {
    const entry = byMonth.get(m)!;
    return {
      ...entry,
      cost_usdt: money(entry.cost_usdt, 4),
      cost_bdt: money(entry.cost_bdt),
      revenue_bdt: money(entry.revenue_bdt),
      profit_bdt: money(entry.profit_bdt),
    };
  });
}

/** The last `count` months, newest first, in Bangladesh time. */
export function lastMonths(count: number, now = new Date()): string[] {
  const current = dhakaMonth(now);
  let year = Number(current.slice(0, 4));
  let month = Number(current.slice(5, 7));
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(`${year}-${String(month).padStart(2, '0')}`);
    month -= 1;
    if (month === 0) {
      month = 12;
      year -= 1;
    }
  }
  return out;
}

/** Read-only view of our RechargeGames account for admins. */
@Injectable()
export class SupplierAccountService {
  private readonly logger = new Logger(SupplierAccountService.name);
  private walletCache: { expiresAt: number; value: any } | null = null;

  constructor(
    private readonly supabase: SupabaseService,
    private readonly recharge: RechargeGamesClient,
  ) {}

  /** Balance, low-balance warning and what each charge was for. */
  async wallet() {
    if (this.walletCache && this.walletCache.expiresAt > Date.now()) {
      return this.walletCache.value;
    }
    const raw = await this.ask(() => this.recharge.getBalance());
    const balance = Number.parseFloat(String(raw?.balance_usdt ?? ''));
    if (!Number.isFinite(balance)) {
      throw new BadGatewayException('RechargeGames did not return a balance');
    }

    const ledger = (Array.isArray(raw.ledger) ? raw.ledger : []).slice(0, 100);
    const refs = [
      ...new Set(ledger.map((entry) => String(entry.ref ?? '')).filter(Boolean)),
    ];
    const shopOrders = await this.shopOrdersBy('supplier_order_id', refs);
    const bySupplierId = new Map(
      shopOrders.map((order) => [order.supplier_order_id, order]),
    );

    const configured = Number.parseFloat(
      process.env.RECHARGEGAME_LOW_BALANCE_USDT ?? '',
    );
    const lowLimit = Number.isFinite(configured) ? configured : 20;
    const value = {
      balance_usdt: balance,
      low: balance <= lowLimit,
      low_limit_usdt: lowLimit,
      checked_at: new Date().toISOString(),
      history: ledger.map((entry) => ({
        at: toIso(entry.at),
        kind: entry.kind ?? null,
        amount_usdt: Number(entry.amount) || 0,
        balance_after_usdt:
          entry.balance_after === undefined || entry.balance_after === null
            ? null
            : Number(entry.balance_after),
        note: entry.note ?? null,
        supplier_order_id: entry.ref ?? null,
        shop_order: brief(bySupplierId.get(String(entry.ref ?? ''))),
      })),
    };
    this.walletCache = { value, expiresAt: Date.now() + WALLET_CACHE_MS };
    return value;
  }

  /**
   * What RechargeGames costs us: wallet balance plus supplier orders per
   * month for the last year, from our own orders.
   */
  async spend() {
    const months = lastMonths(12);
    const oldest = months.at(-1)!;
    // Start of the oldest month in Bangladesh time.
    const since = new Date(
      new Date(`${oldest}-01T00:00:00Z`).getTime() - DHAKA_OFFSET_MS,
    ).toISOString();

    const [ordersResult, rateResult, walletResult] = await Promise.all([
      this.supabase.client
        .from('orders')
        .select(
          'status, supplier_status, amount, cost_price, quantity, pricing_snapshot, supplier_submitted_at, created_at',
        )
        .not('supplier_order_id', 'is', null)
        .gte('supplier_submitted_at', since)
        .limit(20000),
      this.supabase.client
        .from('suppliers')
        .select('usdt_rate')
        .eq('slug', 'rechargegames')
        .maybeSingle(),
      this.recharge.isConfigured()
        ? this.wallet().then(
            (value) => ({ value, error: null as string | null }),
            (error: unknown) => ({
              value: null,
              error: error instanceof Error ? error.message : String(error),
            }),
          )
        : Promise.resolve({
            value: null,
            error: 'RECHARGEGAME_API_KEY is not set on the server.',
          }),
    ]);
    if (ordersResult.error) {
      this.logger.error(`Load supplier spend failed: ${ordersResult.error.message}`);
      throw new InternalServerErrorException('Unable to load supplier spend');
    }

    const rateValue = Number(rateResult.data?.usdt_rate);
    const rate = Number.isFinite(rateValue) && rateValue > 0 ? rateValue : null;
    const summary = summariseSpend(ordersResult.data ?? [], months);
    const wallet = walletResult.value;
    const balance = wallet ? Number(wallet.balance_usdt) : null;

    return {
      wallet: {
        configured: this.recharge.isConfigured(),
        balance_usdt: balance,
        balance_bdt:
          balance !== null && rate !== null ? money(balance * rate) : null,
        low: wallet?.low ?? false,
        low_limit_usdt: wallet?.low_limit_usdt ?? null,
        checked_at: wallet?.checked_at ?? null,
        error: walletResult.error,
      },
      usdt_rate: rate,
      this_month: summary[0],
      months: summary,
      topups: (wallet?.history ?? [])
        .filter((entry: any) => Number(entry.amount_usdt) > 0)
        .slice(0, 20)
        .map((entry: any) => ({
          at: entry.at,
          kind: entry.kind,
          amount_usdt: Number(entry.amount_usdt),
          note: entry.note,
        })),
    };
  }

  /** Orders as the supplier sees them, newest first. */
  async listOrders(filters: { status?: string; limit?: number }) {
    const orders = await this.ask(() =>
      this.recharge.listOrders({
        status: filters.status,
        limit: Math.min(Math.max(filters.limit || 50, 1), MAX_ORDERS),
      }),
    );
    const byNumber = await this.shopOrdersForRefs(orders);
    return {
      data: orders.map((order) => ({
        // Gift card codes (`delivery_note`) are left out on purpose.
        supplier_order_id: order.order_id,
        status: statusOf(order),
        product: order.product ?? null,
        quantity: order.quantity ?? null,
        player_id: order.player_id ?? null,
        server_id: order.server_id ?? null,
        price_usdt: order.price_usdt ?? null,
        failure_reason: order.failure_reason ?? null,
        test: order.test === true,
        created_at: toIso(order.created_at),
        shop_order: brief(this.matchShopOrder(order, byNumber)),
      })),
    };
  }

  /** Find orders where the shop and the supplier disagree. Changes nothing. */
  async compare(days = 7) {
    const since = Date.now() - days * DAY_MS;
    const [listed, submitted, submitting] = await Promise.all([
      this.ask(() =>
        this.recharge.listOrders({
          since: Math.floor(since / 1000),
          limit: MAX_ORDERS,
        }),
      ),
      this.loadSubmitted(new Date(since).toISOString()),
      this.loadSubmitting(),
    ]);

    const supplierOrders = new Map(listed.map((o) => [o.order_id, o]));
    const unanswered = submitting.map((order) => {
      const attempt = Number(order.supplier_attempt) || 1;
      return attempt > 1
        ? `${order.order_number}-R${attempt}`
        : order.order_number;
    });
    // A multi-quantity order gets a numbered ref for each part.
    await this.lookUp(
      supplierOrders,
      'buyerRefs',
      unanswered.flatMap((ref) => [ref, `${ref}-1`]),
    );

    const byNumber = await this.shopOrdersForRefs([...supplierOrders.values()]);
    const shopOrders = new Map<string, ShopOrder>();
    for (const order of [...submitted, ...submitting, ...byNumber.values()]) {
      shopOrders.set(order.id, order);
    }
    // Older than the window or beyond the list limit: ask for it by ID.
    const missing = [...shopOrders.values()]
      .flatMap(linkedIds)
      .filter((id) => !supplierOrders.has(id));
    await this.lookUp(supplierOrders, 'ids', missing);

    const issues: Array<{
      kind: SupplierIssueKind;
      message: string;
      shop_order: ReturnType<typeof brief>;
      supplier_order_ids: string[];
    }> = [];
    const report = (
      kind: SupplierIssueKind,
      order: ShopOrder | undefined,
      ids: string[],
    ) =>
      issues.push({
        kind,
        message: ISSUE_TEXT[kind],
        shop_order: brief(order),
        supplier_order_ids: ids,
      });

    const known = new Set<string>();
    let checked = 0;
    for (const order of shopOrders.values()) {
      const ids = linkedIds(order);
      if (ids.length === 0) continue;
      checked += 1;
      for (const id of ids) known.add(id);
      const kind = this.judge(
        order,
        ids.map((id) => supplierOrders.get(id)),
      );
      if (kind) report(kind, order, ids);
    }

    const answered = new Set<string>();
    const waiting = new Set(submitting.map((order) => order.id));
    for (const supplierOrder of supplierOrders.values()) {
      if (known.has(supplierOrder.order_id)) continue;
      const order = this.matchShopOrder(supplierOrder, byNumber);
      if (order && waiting.has(order.id)) answered.add(order.id);
      // A failed attempt costs nothing, unless the shop still waits for it.
      else if (statusOf(supplierOrder) === 'failed') continue;
      report(order ? 'not_linked' : 'not_in_shop', order, [
        supplierOrder.order_id,
      ]);
    }
    for (const order of submitting) {
      if (!answered.has(order.id)) report('submit_unknown', order, []);
    }

    return {
      days,
      checked: checked + submitting.length,
      /** True when there were more orders than one check covers. */
      truncated: listed.length >= MAX_ORDERS || submitted.length >= MAX_ORDERS,
      issues,
    };
  }

  private judge(
    order: ShopOrder,
    parts: Array<RechargeGamesOrder | undefined>,
  ): SupplierIssueKind | null {
    if (parts.some((part) => !part)) return 'not_at_supplier';
    const statuses = parts.map((part) => statusOf(part!));
    if (statuses.some((status) => !['delivered', 'failed'].includes(status))) {
      return ['delivered', 'failed'].includes(order.status)
        ? 'supplier_pending'
        : null;
    }
    if (statuses.every((status) => status === 'failed')) {
      return order.status === 'failed' ? null : 'supplier_failed';
    }
    if (
      statuses.every((status) => status === 'delivered') &&
      !(Number(order.supplier_failed_parts) > 0)
    ) {
      return order.status === 'delivered' ? null : 'supplier_delivered';
    }
    // Partly delivered: only an admin can decide, so report until they do.
    return order.status === 'confirmed' ? 'supplier_partial' : null;
  }

  private async lookUp(
    found: Map<string, RechargeGamesOrder>,
    key: 'ids' | 'buyerRefs',
    values: string[],
  ) {
    const pages = await Promise.all(
      chunks([...new Set(values)]).map((page) =>
        this.ask(() =>
          this.recharge.listOrders({ [key]: page, limit: MAX_ORDERS }),
        ),
      ),
    );
    for (const order of pages.flat()) found.set(order.order_id, order);
  }

  private matchShopOrder(
    order: RechargeGamesOrder,
    byNumber: Map<string, ShopOrder>,
  ): ShopOrder | undefined {
    return possibleOrderNumbers(order.buyer_ref)
      .map((number) => byNumber.get(number))
      .find(Boolean);
  }

  private async shopOrdersForRefs(orders: RechargeGamesOrder[]) {
    const numbers = new Set(
      orders.flatMap((order) => possibleOrderNumbers(order.buyer_ref)),
    );
    const found = await this.shopOrdersBy('order_number', [...numbers]);
    return new Map(found.map((order) => [order.order_number, order]));
  }

  private async shopOrdersBy(
    column: 'order_number' | 'supplier_order_id',
    values: string[],
  ): Promise<ShopOrder[]> {
    const pages = await Promise.all(
      chunks(values).map(async (page) => {
        const { data, error } = await this.supabase.client
          .from('orders')
          .select(SHOP_COLUMNS)
          .in(column, page);
        if (error) this.fail('Load matching orders', error);
        return (data ?? []) as ShopOrder[];
      }),
    );
    return pages.flat();
  }

  private async loadSubmitted(since: string): Promise<ShopOrder[]> {
    const { data, error } = await this.supabase.client
      .from('orders')
      .select(SHOP_COLUMNS)
      .gte('supplier_submitted_at', since)
      .order('supplier_submitted_at', { ascending: false })
      .limit(MAX_ORDERS);
    if (error) this.fail('Load submitted orders', error);
    return (data ?? []) as ShopOrder[];
  }

  /** Top-ups that were sent but never answered, however old they are. */
  private async loadSubmitting(): Promise<ShopOrder[]> {
    const { data, error } = await this.supabase.client
      .from('orders')
      .select(SHOP_COLUMNS)
      .eq('supplier_status', SUPPLIER_SUBMITTING)
      .is('supplier_order_id', null)
      .order('created_at', { ascending: false })
      .limit(LOOKUP_SIZE);
    if (error) this.fail('Load unanswered orders', error);
    // Leave out a submit that may still be running.
    return ((data ?? []) as ShopOrder[]).filter(
      (order) =>
        !order.updated_at ||
        Date.now() - new Date(order.updated_at).getTime() > SUBMIT_GRACE_MS,
    );
  }

  private fail(action: string, error: { message: string }): never {
    this.logger.error(`${action} failed: ${error.message}`);
    throw new InternalServerErrorException('Unable to load orders right now');
  }

  private async ask<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof RechargeGamesApiError)) throw error;
      if (error.code === 'not_configured') {
        throw new ServiceUnavailableException(error.message);
      }
      throw new BadGatewayException(`RechargeGames: ${error.message}`);
    }
  }
}
