import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  HttpException,
  HttpStatus,
  InternalServerErrorException,
  Logger,
  Optional,
} from '@nestjs/common';

import { randomBytes } from 'node:crypto';
import { isSellablePackage, loadRegionRules } from '../pricing/package-region.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import {
  orderNotification,
  type OrderEvent,
} from '../notifications/order-messages.js';
import { PlayersService } from '../players/players.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { SupplierOrdersService } from '../pricing/supplier-orders.service.js';
import { customerDelivery } from './order-delivery.js';
import {
  canEncryptAccountLogins,
  encryptAccountLogin,
  maskEmail,
} from '../common/account-login.js';
import type { CreateOrderDto } from './dto/create-order.dto.js';
import type { SubmitPaymentDto } from './dto/submit-payment.dto.js';

export const ORDER_STATUSES = [
  'pending',
  'submitted',
  'confirmed',
  'delivered',
  'failed',
  'rejected',
] as const;

type OrderStatus = (typeof ORDER_STATUSES)[number];

type OrderNotes = Record<string, unknown>;

export interface OrderListFilters {
  status?: string;
  page?: number;
  limit?: number;
  search?: string;
  paymentMethod?: string;
  refundStatus?: string;
}

/** Customer-facing order row — explicit columns only (no cost/profit). */
export interface CustomerOrder {
  id: string;
  order_number: string;
  status: string;
  product_name: string;
  player_id: string | null;
  quantity: number;
  amount: number;
  currency: string;
  payment_method: string | null;
  payment_id: string | null;
  sender_number: string | null;
  game_id: string | null;
  package_id: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string | null;
  completed_at: string | null;
  refund_status: string;
  refund_amount: number | null;
  refunded_at: string | null;
}

export interface PaginatedOrders {
  data: CustomerOrder[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

interface ResolvedOrderProduct {
  /** player: top-up to a player ID; code: gift card code; account: subscription. */
  delivery?: 'player' | 'code' | 'account';
  gameId: string | null;
  packageId: string | null;
  gameName: string;
  packageName: string;
  price: number;
  costPrice: number | null;
  supplierId?: string | null;
  supplierProductId?: string | null;
  supplierProductKey?: string | null;
  supplierPrice?: number | null;
  supplierCurrency?: string | null;
  exchangeRate?: number | null;
  profitMargin?: number | null;
  pricingMode?: string | null;
  username: string | null;
}

type OrderActorRole = 'admin' | 'super_admin' | 'customer' | 'system';

interface AuditInput {
  orderId: string;
  action: string;
  actorId?: string | null;
  actorRole?: OrderActorRole;
  fromStatus?: string | null;
  toStatus?: string | null;
  metadata?: Record<string, unknown>;
}

function parseNotes(notes: unknown): OrderNotes {
  if (typeof notes === 'string') {
    try {
      const parsed: unknown = JSON.parse(notes);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as OrderNotes;
      }
    } catch {
      // ignore malformed JSON and keep raw value
    }
    return { memo: notes };
  }
  if (notes && typeof notes === 'object' && !Array.isArray(notes)) {
    return notes as OrderNotes;
  }
  return {};
}

const PRICE_VALID_MS = 24 * 60 * 60 * 1000;
const MAX_OPEN_ORDERS = 5;
/** Unpaid (pending) orders expire after this long. */
export const UNPAID_ORDER_TTL_MS = 24 * 60 * 60 * 1000;

/** Order notes a customer may see; admin ids and failure reasons stay internal. */
const CUSTOMER_NOTE_KEYS = [
  'delivery',
  'accountEmail',
  'verifiedUsername',
  'quantity',
  'region',
  'serverId',
  'rejectionReason',
  'expired',
] as const;

/** A transaction ID as stored and compared: letters and digits, in capitals. */
export function normalizeTrxId(value: string | null | undefined): string {
  return String(value ?? '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

export function customerNotes(notes: unknown): string | null {
  let parsed: any = notes;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const safe: Record<string, unknown> = {};
  for (const key of CUSTOMER_NOTE_KEYS) {
    if (parsed[key] !== undefined) safe[key] = parsed[key];
  }
  return Object.keys(safe).length ? JSON.stringify(safe) : null;
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}
const MAX_ORDERS_PER_WINDOW = 15;
const ORDER_WINDOW_MS = 10 * 60 * 1000;

/** Supplier states in which nothing more will be topped up automatically. */
const SETTLED_SUPPLIER_STATUSES = [
  'failed',
  'partially_delivered',
  'partially_failed',
];

export interface SupplierCheck {
  /** The admin checked the supplier panel and accepts the double top-up risk. */
  supplierChecked?: boolean;
  /** Gift card codes the admin sends by hand (orders not sent to a supplier). */
  codes?: string;
}

/** Changing an order by hand while the supplier works can pay or top up twice. */
function assertSupplierSettled(
  order: any,
  check: SupplierCheck,
  alsoAllowed: string[] = [],
): void {
  const status = order.supplier_status;
  if (
    !status ||
    check.supplierChecked === true ||
    SETTLED_SUPPLIER_STATUSES.includes(status) ||
    alsoAllowed.includes(status)
  ) {
    return;
  }
  throw new ConflictException(
    status === 'submitting'
      ? 'The supplier may have accepted this order. Submit it to the supplier again to find out, or check the supplier panel and send supplierChecked: true.'
      : `Supplier order is '${status}'. Sync it first, or check the supplier panel and send supplierChecked: true.`,
  );
}

@Injectable()
export class OrderService {
  private readonly logger = new Logger(OrderService.name);

  constructor(
    private readonly supabase: SupabaseService,
    @Optional() private readonly supplierOrders?: SupplierOrdersService,
    @Optional() private readonly players?: PlayersService,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly settings?: SettingsService,
  ) {}

  private async notifyCustomer(
    event: OrderEvent,
    order: any,
    detail?: string | null,
  ) {
    await this.notifications?.notifyUser(
      order.user_id,
      orderNotification(event, order, detail),
    );
  }

  private fail(action: string, error: unknown): never {
    const message =
      typeof error === 'object' && error && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
    this.logger.error(`${action} failed: ${message}`);
    throw new InternalServerErrorException('Unable to process order right now');
  }

  private async audit(input: AuditInput) {
    const { error } = await this.supabase.client.from('order_audit_logs').insert({
      order_id: input.orderId,
      action: input.action,
      actor_id: input.actorId ?? null,
      actor_role: input.actorRole ?? 'system',
      from_status: input.fromStatus ?? null,
      to_status: input.toStatus ?? null,
      metadata: input.metadata ?? {},
    });

    // Audit logging must never break the customer/admin action itself.
    if (error) {
      this.logger.warn(
        `Audit log failed for order ${input.orderId}: ${error.message}`,
      );
    }
  }

  private async resolveOrderProduct(
    dto: CreateOrderDto,
  ): Promise<ResolvedOrderProduct> {
    if (!dto.packageId) {
      throw new BadRequestException('packageId is required');
    }

    const { data, error } = await this.supabase.client
      .from('packages')
      .select(
        'id, game_id, name, region, package_identifier, price, selling_price, is_active, is_published, supplier_available, supplier_id, supplier_product_id, supplier_product_key, supplier_price, supplier_currency, exchange_rate, profit_margin, pricing_mode, games(id, name, slug, supplier_game_slug, is_active, is_published, requires_uid, requires_server_id, requires_account)',
      )
      .eq('id', dto.packageId)
      .maybeSingle();

    if (error) this.fail('Fetch package', error);
    if (
      !data ||
      !data.is_active ||
      data.is_published === false ||
      data.supplier_available === false
    ) {
      throw new BadRequestException('Package is not available');
    }
    const extra = (await loadRegionRules(this.supabase.client, [data.game_id])).get(data.game_id) ?? [];
    if (!isSellablePackage(data, extra)) {
      throw new BadRequestException('Package is not available');
    }
    if (Number(data.selling_price) <= 0) {
      throw new BadRequestException('Package price is not configured');
    }

    const game: any = data.games;
    if (!game || game.is_active === false || game.is_published === false) {
      throw new BadRequestException('Game is not available');
    }
    // A subscription asks for the account login, never a player ID.
    const needsPlayer = !game.requires_account && Boolean(game.requires_uid);
    const needsServer = !game.requires_account && Boolean(game.requires_server_id);
    if (needsPlayer && !dto.playerId?.trim()) {
      throw new BadRequestException('Player UID is required for this game');
    }
    if (needsServer && !dto.serverId?.trim()) {
      throw new BadRequestException('Server ID is required for this game');
    }
    if (game.requires_account) {
      // Subscriptions are sold only through RechargeGames.
      if (!game.supplier_game_slug || !data.supplier_product_key) {
        throw new BadRequestException('Package is not available');
      }
      if (!dto.accountEmail?.trim() || !dto.accountPassword) {
        throw new BadRequestException(
          'Enter the email and password of the account the subscription is for.',
        );
      }
      if (!canEncryptAccountLogins()) {
        throw new BadRequestException('Subscriptions are not available right now.');
      }
      if ((dto.quantity ?? 1) !== 1) {
        throw new BadRequestException('A subscription can be bought one at a time.');
      }
    }
    // The client also shows a name, but only this one is trusted and stored.
    const player = needsPlayer
      ? await this.players?.checkPlayer(
          game,
          dto.playerId!.trim(),
          dto.serverId?.trim(),
        )
      : undefined;

    return {
      gameId: game.id ?? data.game_id,
      packageId: data.id,
      gameName: game.name,
      packageName: data.name,
      price: Number(data.selling_price),
      // Supplier cost comes from the package. 0 means "not worked out yet"
      // (no USDT rate when it was imported), so it is stored as unknown
      // rather than as free, which would count the whole sale as profit.
      costPrice: Number(data.price) > 0 ? Number(data.price) : null,
      supplierId: data.supplier_id ?? null,
      supplierProductId: data.supplier_product_id ?? null,
      supplierProductKey: data.supplier_product_key ?? null,
      supplierPrice:
        data.supplier_price === null || data.supplier_price === undefined
          ? null
          : Number(data.supplier_price),
      supplierCurrency: data.supplier_currency ?? null,
      exchangeRate:
        data.exchange_rate === null || data.exchange_rate === undefined
          ? null
          : Number(data.exchange_rate),
      profitMargin:
        data.profit_margin === null || data.profit_margin === undefined
          ? null
          : Number(data.profit_margin),
      pricingMode: data.pricing_mode ?? null,
      username: player?.username ?? null,
      delivery: game.requires_account ? 'account' : needsPlayer || needsServer ? 'player' : 'code',
    };
  }

  /** Step 1: customer confirms what they're buying -> pending order + payment instructions */
  async createPending(dto: CreateOrderDto, userId: string) {
    // Maintenance pauses new orders; orders already placed can still be paid.
    await this.settings?.assertStoreOpen();
    // The per-customer limits and the package lookup run together; a limit
    // error still wins over a package error.
    const [limits, lookup] = await Promise.allSettled([
      this.assertCanOrder(userId),
      this.resolveOrderProduct(dto),
    ]);
    if (limits.status === 'rejected') throw limits.reason;
    if (lookup.status === 'rejected') throw lookup.reason;
    const product = lookup.value;
    // Defensive clamp: class-validator already enforces 1-50, but this keeps
    // the stored totals sane if the service is ever called directly.
    const quantity = Math.min(Math.max(Math.trunc(dto.quantity ?? 1), 1), 50);
    // Rounded to paisa: 86.7 × 3 is 260.09999999999997 in floating point.
    const totalAmount = roundMoney(product.price * quantity);
    const totalCost =
      product.costPrice === null ? null : roundMoney(product.costPrice * quantity);
    const orderNumber = `SGS-${Date.now()}-${randomBytes(4).toString('hex')}`;
    const nowIso = new Date().toISOString();
    const pricingSnapshot = {
      capturedAt: nowIso,
      packageId: product.packageId,
      packageName: product.packageName,
      pricingMode: product.pricingMode ?? 'MANUAL',
      sellingPrice: product.price,
      supplierCostPrice: product.costPrice,
      quantity,
      totalAmount,
      totalCost,
      currency: 'BDT',
      supplierId: product.supplierId ?? null,
      supplierProductId: product.supplierProductId ?? null,
      supplierProductKey: product.supplierProductKey ?? null,
      supplierPrice: product.supplierPrice ?? null,
      supplierCurrency: product.supplierCurrency ?? null,
      exchangeRate: product.exchangeRate ?? null,
      profitMargin: product.profitMargin ?? null,
    };

    const { data, error } = await this.supabase.client
      .from('orders')
      .insert({
        user_id: userId,
        order_number: orderNumber,
        status: 'pending',
        product_name: `${product.gameName} - ${product.packageName}`,
        player_id: product.delivery === 'player' ? (dto.playerId?.trim() ?? null) : null,
        account_login_enc:
          product.delivery === 'account'
            ? encryptAccountLogin({
                email: dto.accountEmail!.trim(),
                password: dto.accountPassword!,
              })
            : null,
        quantity,
        amount: totalAmount,
        cost_price: totalCost,
        currency: 'BDT',
        // NOT NULL in schema; replaced when the customer submits payment.
        sender_number: '',
        game_id: product.gameId,
        package_id: product.packageId,
        supplier_id: product.supplierId ?? null,
        supplier_product_key: product.supplierProductKey ?? null,
        pricing_snapshot: pricingSnapshot,
        notes: JSON.stringify({
          gameId: product.gameId,
          gameName: product.gameName,
          packageName: product.packageName,
          quantity,
          region: dto.region ?? null,
          serverId: dto.serverId ?? null,
          verifiedUsername: product.username,
          // How the customer receives it: top-up to a player, a code, or
          // activated on their own account (shown masked).
          delivery: product.delivery,
          accountEmail:
            product.delivery === 'account' ? maskEmail(dto.accountEmail!.trim()) : null,
        }),
      })
      .select()
      .single();

    if (error || !data) this.fail('Create order', error ?? 'No data returned');

    await this.audit({
      orderId: data.id,
      action: 'order_created',
      actorId: userId,
      actorRole: 'customer',
      toStatus: 'pending',
      metadata: {
        orderNumber: data.order_number,
        packageId: product.packageId,
        gameId: product.gameId,
        quantity,
        amount: totalAmount,
      },
    });

    return {
      orderId: data.id,
      orderNumber: data.order_number,
      buyerRef: data.order_number,
      username: product.username,
      amount: Number(data.amount),
      status: data.status,
    };
  }

  /**
   * Per-customer limits, counted in the database so they hold across every
   * server instance: a few unpaid orders at a time and a cap per 10 minutes.
   * Each order runs a player lookup, so spam costs money.
   */
  private async assertCanOrder(userId: string) {
    const since = new Date(Date.now() - ORDER_WINDOW_MS).toISOString();
    const [open, recent] = await Promise.all([
      this.supabase.client
        .from('orders')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .eq('status', 'pending')
        // Unpaid orders older than a day no longer count; they expire.
        .gte('created_at', new Date(Date.now() - UNPAID_ORDER_TTL_MS).toISOString()),
      this.supabase.client
        .from('orders')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .gte('created_at', since),
    ]);
    if (open.error) this.fail('Count open orders', open.error);
    if (recent.error) this.fail('Count recent orders', recent.error);
    if ((open.count ?? 0) >= MAX_OPEN_ORDERS) {
      throw new HttpException(
        `You already have ${MAX_OPEN_ORDERS} unpaid orders. Pay or wait for them to expire before ordering again.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if ((recent.count ?? 0) >= MAX_ORDERS_PER_WINDOW) {
      throw new HttpException(
        'Too many orders in a short time. Please wait a few minutes.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * Closes orders the customer never paid for (still pending after a day) and
   * erases any subscription login they held. Run by the daily job.
   */
  async expireUnpaid(): Promise<{ expired: number }> {
    const cutoff = new Date(Date.now() - UNPAID_ORDER_TTL_MS).toISOString();
    const { data: stale, error } = await this.supabase.client
      .from('orders')
      .select('id, notes')
      .eq('status', 'pending')
      .lt('created_at', cutoff)
      .limit(500);
    if (error) this.fail('Find unpaid orders', error);
    let expired = 0;
    const now = new Date().toISOString();
    for (const order of (stale ?? []) as any[]) {
      const notes = { ...parseNotes(order.notes), rejectionReason: 'Not paid in time', expired: true };
      const { data, error: updateError } = await this.supabase.client
        .from('orders')
        .update({ status: 'rejected', notes: JSON.stringify(notes), account_login_enc: null, updated_at: now })
        .eq('id', order.id)
        .eq('status', 'pending')
        .select('id')
        .maybeSingle();
      if (updateError) this.fail('Expire unpaid order', updateError);
      if (data) expired += 1;
    }
    return { expired };
  }

  /** Step 2: customer sends money, then submits the transaction ID */
  async submitPayment(id: string, dto: SubmitPaymentDto, userId: string) {
    const trxId = normalizeTrxId(dto.trxId);
    const senderNumber = dto.senderNumber.trim();

    if (!trxId || !senderNumber) {
      throw new BadRequestException(
        'Transaction ID and sender number are required',
      );
    }

    // Atomic + ownership-scoped update: a customer can only submit payment
    // for their own order, and only while it is still pending.
    const { data, error } = await this.supabase.client
      .from('orders')
      .update({
        payment_method: dto.paymentMethod,
        sender_number: senderNumber,
        payment_id: trxId,
        status: 'submitted',
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('user_id', userId)
      .eq('status', 'pending')
      // An order left unpaid for a day has expired; its price may be stale.
      .gte('created_at', new Date(Date.now() - UNPAID_ORDER_TTL_MS).toISOString())
      .select()
      .maybeSingle();

    if (error) {
      if (error.code === '23505') {
        throw new ConflictException('This transaction ID has already been used');
      }
      this.fail('Submit payment', error);
    }

    if (!data) {
      throw new ConflictException(
        'This order can no longer be paid: payment was already sent, or it expired after 24 hours. Please place a new order.',
      );
    }

    await this.audit({
      orderId: id,
      action: 'payment_submitted',
      actorId: userId,
      actorRole: 'customer',
      fromStatus: 'pending',
      toStatus: 'submitted',
      metadata: {
        paymentMethod: dto.paymentMethod,
        trxId,
      },
    });

    return {
      message: 'Payment submitted — awaiting confirmation.',
      orderId: id,
      status: data.status,
    };
  }

  /** Customer polls this for their own order status */
  async getCustomerOrder(id: string, userId: string) {
    // Explicit columns: cost/profit and internal fields must never reach the customer.
    const { data, error } = await this.supabase.client
      .from('orders')
      .select(
        'id, order_number, status, product_name, player_id, quantity, amount, currency, payment_method, payment_id, sender_number, game_id, package_id, notes, created_at, updated_at, completed_at, refund_status, refund_amount, refunded_at, supplier_delivery_note',
      )
      .eq('id', id)
      .eq('user_id', userId)
      .maybeSingle();

    if (error) this.fail('Fetch order', error);
    if (!data) throw new NotFoundException('Order not found');

    const { supplier_delivery_note: note, ...order } = data as any;
    return { ...order, ...customerDelivery(order, note), notes: customerNotes(order.notes) };
  }

  /**
   * Customer's own order history: every status (pending through rejected),
   * newest first, searchable and paginated. Same explicit column list as
   * getCustomerOrder — cost/profit never leave the admin side.
   */
  async listMine(
    userId: string,
    filters: OrderListFilters = {},
  ): Promise<PaginatedOrders> {
    const normalizedStatus = (filters.status || 'all').toLowerCase();
    if (
      normalizedStatus !== 'all' &&
      !ORDER_STATUSES.includes(normalizedStatus as OrderStatus)
    ) {
      throw new BadRequestException('Invalid order status filter');
    }

    const safeLimit = Number.isFinite(filters.limit)
      ? Math.min(Math.max(Math.trunc(filters.limit!), 1), 100)
      : 12;
    const safePage = Number.isFinite(filters.page)
      ? Math.max(Math.trunc(filters.page!), 1)
      : 1;

    let query = this.supabase.client
      .from('orders')
      .select(
        'id, order_number, status, product_name, player_id, quantity, amount, currency, payment_method, payment_id, sender_number, game_id, package_id, notes, created_at, updated_at, completed_at, refund_status, refund_amount, refunded_at, supplier_delivery_note',
        { count: 'exact' },
      )
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .range((safePage - 1) * safeLimit, safePage * safeLimit - 1);

    if (normalizedStatus !== 'all') query = query.eq('status', normalizedStatus);

    const search = filters.search?.trim().replace(/[^A-Za-z0-9._-]/g, '');
    if (search) {
      const terms = [
        `order_number.ilike.%${search}%`,
        `player_id.ilike.%${search}%`,
        `payment_id.ilike.%${search}%`,
      ];
      if (/^[0-9a-f-]{36}$/i.test(search)) terms.push(`id.eq.${search}`);
      query = query.or(terms.join(','));
    }

    const { data, error, count } = await query;
    if (error) this.fail('List customer orders', error);

    return {
      data: ((data ?? []) as any[]).map(({ supplier_delivery_note: note, ...order }) => ({
        ...order,
        ...customerDelivery(order, note),
        notes: customerNotes(order.notes),
      })),
      pagination: {
        page: safePage,
        limit: safeLimit,
        total: count ?? 0,
        totalPages: count ? Math.ceil(count / safeLimit) : 0,
      },
    };
  }

  async getCustomerOrderHistory(id: string, userId: string) {
    const order = await this.getCustomerOrder(id, userId);
    return this.getHistory(order.id);
  }

  /** Internal admin lookup used for conflict checks. */
  private async getOne(id: string) {
    const { data, error } = await this.supabase.client
      .from('orders')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error) this.fail('Fetch order', error);
    if (!data) throw new NotFoundException('Order not found');
    return data;
  }

  async getAdminOrder(id: string) {
    const order = await this.getOne(id);

    const [userResult, gameResult, packageResult] = await Promise.all([
      this.supabase.client
        .from('users')
        .select('id, email, name, status, is_deleted, created_at')
        .eq('id', order.user_id)
        .maybeSingle(),
      order.game_id
        ? this.supabase.client
            .from('games')
            .select('id, name, slug, image_url')
            .eq('id', order.game_id)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null } as any),
      order.package_id
        ? this.supabase.client
            .from('packages')
            .select(
              'id, name, price, selling_price, region, package_identifier, supplier_id, supplier_product_id, supplier_product_key, supplier_price, supplier_currency, pricing_mode, is_active, supplier_available',
            )
            .eq('id', order.package_id)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null } as any),
    ]);

    if (userResult.error) this.fail('Fetch order customer', userResult.error);

    const amount = Number(order.amount) || 0;
    const cost =
      order.cost_price === null || order.cost_price === undefined
        ? null
        : Number(order.cost_price) || 0;

    return {
      ...order,
      customer: userResult.data ?? null,
      game: gameResult.data ?? null,
      package: packageResult.data ?? null,
      profit: cost === null ? null : Math.round((amount - cost) * 100) / 100,
      margin:
        cost === null || amount <= 0
          ? null
          : Math.round(((amount - cost) / amount) * 10000) / 100,
    };
  }

  async getHistory(orderId: string) {
    const { data, error } = await this.supabase.client
      .from('order_audit_logs')
      .select('*')
      .eq('order_id', orderId)
      .order('created_at', { ascending: true });

    if (error) this.fail('Fetch order history', error);
    return data ?? [];
  }

  /** Payment status history for a single order (admin view). */
  async getPaymentHistory(orderId: string) {
    const order = await this.getOne(orderId);

    const { data, error } = await this.supabase.client
      .from('order_audit_logs')
      .select('*')
      .eq('order_id', orderId)
      .in('action', [
        'payment_submitted',
        'payment_confirmed',
        'payment_rejected',
      ])
      .order('created_at', { ascending: true });

    if (error) this.fail('Fetch payment history', error);

    return {
      order: {
        id: order.id,
        orderNumber: order.order_number,
        status: order.status,
        amount: order.amount,
        currency: order.currency,
        paymentMethod: order.payment_method,
        trxId: order.payment_id,
        senderNumber: order.sender_number,
        createdAt: order.created_at,
        updatedAt: order.updated_at,
      },
      history: data ?? [],
    };
  }

  /** Admin: orders filtered by status/search/payment method, paginated */
  async listByStatus(filters: OrderListFilters = {}) {
    const normalizedStatus = (filters.status || 'pending').toLowerCase();
    if (
      normalizedStatus !== 'all' &&
      !ORDER_STATUSES.includes(normalizedStatus as OrderStatus)
    ) {
      throw new BadRequestException('Invalid order status filter');
    }

    const safeLimit = Number.isFinite(filters.limit)
      ? Math.min(Math.max(Math.trunc(filters.limit!), 1), 100)
      : 20;
    const safePage = Number.isFinite(filters.page)
      ? Math.max(Math.trunc(filters.page!), 1)
      : 1;
    const from = (safePage - 1) * safeLimit;
    const to = from + safeLimit - 1;

    let query = this.supabase.client
      .from('orders')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(from, to);

    if (normalizedStatus !== 'all') query = query.eq('status', normalizedStatus);

    if (
      filters.paymentMethod &&
      ['bkash', 'nagad', 'bank'].includes(filters.paymentMethod)
    ) {
      query = query.eq('payment_method', filters.paymentMethod);
    }

    if (filters.refundStatus) {
      query = query.eq('refund_status', filters.refundStatus);
    }

    const search = filters.search?.trim().replace(/[^A-Za-z0-9._-]/g, '');
    if (search) {
      const terms = [
        `order_number.ilike.%${search}%`,
        `player_id.ilike.%${search}%`,
        `payment_id.ilike.%${search}%`,
      ];
      if (/^[0-9a-f-]{36}$/i.test(search)) terms.push(`id.eq.${search}`);
      query = query.or(terms.join(','));
    }

    const { data, error, count } = await query;
    if (error) this.fail('List orders', error);

    const enriched = (data ?? []).map((order: any) => {
      const amount = Number(order.amount) || 0;
      const cost =
        order.cost_price === null || order.cost_price === undefined
          ? null
          : Number(order.cost_price) || 0;
      return {
        ...order,
        profit: cost === null ? null : Math.round((amount - cost) * 100) / 100,
      };
    });

    return {
      data: enriched,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total: count ?? 0,
        totalPages: count ? Math.ceil(count / safeLimit) : 0,
      },
    };
  }

  /**
   * Reason to stop the automatic top-up, or null. The payment is still
   * accepted: the customer has already sent the money at this point.
   */
  private async topUpHoldReason(order: any): Promise<string | null> {
    if (!order.package_id) return 'the package no longer exists';
    const { data: pkg, error } = await this.supabase.client
      .from('packages')
      .select('price, selling_price, is_active, is_published, supplier_available')
      .eq('id', order.package_id)
      .maybeSingle();
    if (error) return 'the current price could not be checked';
    if (!pkg) return 'the package no longer exists';
    if (
      !pkg.is_active ||
      pkg.is_published === false ||
      pkg.supplier_available === false
    ) {
      return 'the package is no longer on sale';
    }

    const quantity = Number(order.quantity) || 1;
    const paid = Number(order.amount) || 0;
    const cost = (Number(pkg.price) || 0) * quantity;
    const originalCost = Number(order.cost_price) || 0;
    if (cost > paid + 0.01 && cost > originalCost + 0.01) {
      return `the cost is now ${cost} BDT but the customer paid ${paid} BDT`;
    }
    const price = (Number(pkg.selling_price) || 0) * quantity;
    const age = Date.now() - new Date(order.created_at).getTime();
    if (price > paid + 0.01 && age > PRICE_VALID_MS) {
      return `the order is over 24 hours old and the price is now ${price} BDT, not ${paid} BDT`;
    }
    return null;
  }

  private async holdTopUp(
    order: any,
    reason: string,
    adminId: string,
    actorRole: 'admin' | 'super_admin' = 'admin',
  ) {
    const message = `Held: ${reason}. Submit it to the supplier manually, or mark it failed and refund it.`;
    const { data, error } = await this.supabase.client
      .from('orders')
      .update({ supplier_failure_reason: message })
      .eq('id', order.id)
      .select()
      .maybeSingle();
    if (error) {
      this.logger.warn(
        `Unable to save hold reason for ${order.order_number}: ${error.message}`,
      );
    }
    await this.audit({
      orderId: order.id,
      action: 'supplier_order_held',
      actorId: adminId,
      actorRole,
      metadata: { reason },
    });
    return {
      ...(data ?? order),
      supplier_result: { submitted: false, held: true, error: message },
    };
  }

  /**
   * Admin confirms the trxId is real against the bKash/Nagad statement.
   * Atomic: only an order whose payment was submitted can be confirmed.
   */
  async confirm(
    id: string,
    adminId: string,
    actorRole: 'admin' | 'super_admin' = 'admin',
  ) {
    const { data, error } = await this.supabase.client
      .from('orders')
      .update({
        status: 'confirmed',
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('status', 'submitted')
      .select()
      .maybeSingle();

    if (error) this.fail('Confirm order', error);
    if (!data) {
      await this.getOne(id); // throws NotFoundException if it doesn't exist
      throw new ConflictException('Order is not awaiting payment confirmation');
    }

    await this.audit({
      orderId: id,
      action: 'payment_confirmed',
      actorId: adminId,
      actorRole,
      fromStatus: 'submitted',
      toStatus: 'confirmed',
      metadata: { paymentMethod: data.payment_method, trxId: data.payment_id },
    });

    await this.notifyCustomer('confirmed', data);

    // Automatic supplier top-up: only supplier-linked packages are submitted.
    // Payment confirmation must succeed even if the supplier call fails; the
    // failure is audited and the admin can retry from the order.
    let latest: any = data;
    let supplierResult: unknown = null;
    if (
      this.supplierOrders &&
      data.supplier_product_key &&
      data.supplier_id &&
      data.status === 'confirmed'
    ) {
      const holdReason = await this.topUpHoldReason(data);
      if (holdReason) return this.holdTopUp(data, holdReason, adminId, actorRole);
      try {
        const result = await this.supplierOrders.submitForOrder(
          id,
          adminId,
          actorRole,
        );
        supplierResult = result;
        if (result && typeof result === 'object' && 'order' in result) {
          const submittedOrder = (result as { order?: unknown }).order;
          if (submittedOrder && typeof submittedOrder === 'object') {
            latest = submittedOrder;
          }
        }
      } catch (error) {
        const message =
          error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `Auto supplier submit failed for order ${data.order_number}: ${message}`,
        );
        supplierResult = { submitted: false, error: message };
        // Keep the reason on the order so the admin sees why nothing happened.
        const { data: withReason } = await this.supabase.client
          .from('orders')
          .update({ supplier_failure_reason: message.slice(0, 1000) })
          .eq('id', id)
          .is('supplier_order_id', null)
          .select()
          .maybeSingle();
        if (withReason) latest = withReason;
      }
    }

    return supplierResult
      ? { ...latest, supplier_result: supplierResult }
      : latest;
  }

  /** Admin rejects: trxId is fake/wrong/doesn't match the amount */
  async reject(
    id: string,
    adminId: string,
    reason?: string,
    actorRole: 'admin' | 'super_admin' = 'admin',
  ) {
    const existing = await this.getOne(id);
    const rejectionReason =
      reason?.trim() || 'Payment could not be verified';
    const notes = {
      ...parseNotes(existing.notes),
      rejectionReason,
      rejectedBy: adminId,
    };

    const { data, error } = await this.supabase.client
      .from('orders')
      .update({
        status: 'rejected',
        notes: JSON.stringify(notes),
        // A rejected order is never sent: drop the subscription login.
        account_login_enc: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .in('status', ['pending', 'submitted'])
      .select()
      .maybeSingle();

    if (error) this.fail('Reject order', error);
    if (!data) throw new ConflictException('Already processed');

    await this.audit({
      orderId: id,
      action: 'payment_rejected',
      actorId: adminId,
      actorRole,
      fromStatus: existing.status,
      toStatus: 'rejected',
      metadata: {
        reason: rejectionReason,
        paymentMethod: existing.payment_method,
        trxId: existing.payment_id,
      },
    });
    await this.notifyCustomer('rejected', data, rejectionReason);

    return data;
  }

  /** Update only if neither status changed since the order was read. */
  private updateUnchanged(existing: any, update: Record<string, unknown>) {
    const query = this.supabase.client
      .from('orders')
      .update(update)
      .eq('id', existing.id)
      .eq('status', existing.status);
    return existing.supplier_status
      ? query.eq('supplier_status', existing.supplier_status)
      : query.is('supplier_status', null);
  }

  /** Admin has manually topped up the player's account -> mark delivered. */
  async markDelivered(
    id: string,
    adminId: string,
    check: SupplierCheck | 'admin' | 'super_admin' = {},
    actorRole: 'admin' | 'super_admin' = 'admin',
  ) {
    const options: SupplierCheck =
      typeof check === 'string' ? {} : check;
    const effectiveRole =
      typeof check === 'string' ? check : actorRole;
    const existing = await this.getOne(id);
    // An order failed by hand can still be delivered by the supplier.
    const correctsFailure =
      existing.status === 'failed' &&
      existing.supplier_status === 'delivered' &&
      existing.refund_status !== 'refunded';
    if (existing.status !== 'confirmed' && !correctsFailure) {
      throw new ConflictException('Payment must be confirmed first');
    }
    // A supplier top-up is only delivered when the supplier says so. If it
    // failed, was never accepted or is still running, nothing reached the
    // player: retry it, or mark the order failed and refund it.
    if (existing.supplier_product_key && existing.supplier_status !== 'delivered') {
      throw new ConflictException(
        existing.supplier_status === 'failed' ||
          existing.supplier_status === 'partially_failed' ||
          existing.supplier_status === 'partially_delivered'
          ? 'The supplier could not deliver this order. Retry the supplier top-up, or mark it failed and refund the customer.'
          : existing.supplier_status
            ? `The supplier has not delivered this order yet (status '${existing.supplier_status}'). Sync it with the supplier first.`
            : 'This order has not been sent to the supplier. Send it to the supplier, or mark it failed and refund the customer.',
      );
    }
    assertSupplierSettled(existing, options, ['delivered']);

    // A gift card delivered by hand needs its code, or the customer gets
    // "your code is ready" with nothing to see.
    const handCodes = (options.codes ?? '').trim();
    const needsHandCode =
      parseNotes(existing.notes).delivery === 'code' &&
      !existing.supplier_product_key &&
      !existing.supplier_delivery_note;
    if (needsHandCode && !handCodes) {
      throw new BadRequestException('Enter the gift card code to send to the customer.');
    }

    const now = new Date().toISOString();
    let query = this.updateUnchanged(existing, {
      ...(handCodes && !existing.supplier_product_key ? { supplier_delivery_note: handCodes } : {}),
      status: 'delivered',
      completed_at: now,
      updated_at: now,
      ...(correctsFailure ? { refund_status: 'none' } : {}),
    });
    if (correctsFailure) query = query.in('refund_status', ['none', 'pending']);
    const { data, error } = await query.select().maybeSingle();

    if (error) this.fail('Deliver order', error);
    if (!data) {
      throw new ConflictException('Order was just changed. Reload and try again.');
    }

    await this.audit({
      orderId: id,
      action: 'order_delivered',
      actorId: adminId,
      actorRole: effectiveRole,
      fromStatus: existing.status,
      toStatus: 'delivered',
      metadata: options.supplierChecked ? { supplierChecked: true } : {},
    });
    await this.notifyCustomer('delivered', data);

    return data;
  }

  /** Admin couldn't complete the manual top-up */
  async markFailed(
    id: string,
    adminId: string,
    reason?: string,
    check: SupplierCheck | 'admin' | 'super_admin' = {},
    actorRole: 'admin' | 'super_admin' = 'admin',
  ) {
    const options: SupplierCheck =
      typeof check === 'string' ? {} : check;
    const effectiveRole =
      typeof check === 'string' ? check : actorRole;
    const existing = await this.getOne(id);
    if (existing.status !== 'confirmed') {
      throw new ConflictException('Payment must be confirmed first');
    }
    assertSupplierSettled(existing, options);
    const failureReason = reason?.trim() || 'Could not complete top-up';
    const notes = {
      ...parseNotes(existing.notes),
      failureReason,
      failedBy: adminId,
    };

    const { data, error } = await this.updateUnchanged(existing, {
      status: 'failed',
      // Confirmed orders are paid, so the money is owed back.
      refund_status: 'pending',
      notes: JSON.stringify(notes),
      updated_at: new Date().toISOString(),
    })
      .select()
      .maybeSingle();

    if (error) this.fail('Fail order', error);
    if (!data) {
      throw new ConflictException('Order was just changed. Reload and try again.');
    }

    await this.audit({
      orderId: id,
      action: 'order_failed',
      actorId: adminId,
      actorRole: effectiveRole,
      fromStatus: 'confirmed',
      toStatus: 'failed',
      metadata: {
        reason: failureReason,
        ...(options.supplierChecked ? { supplierChecked: true } : {}),
      },
    });
    // No "failed" notification: the customer hears from us once the order
    // is retried and delivered, or refunded.

    return data;
  }

  /**
   * Admin has sent the money back for a failed order. This only records the
   * refund; the transfer itself happens outside the system.
   */
  async markRefunded(
    id: string,
    adminId: string,
    input: SupplierCheck & { amount?: number; reference?: string } = {},
    actorRole: 'admin' | 'super_admin' = 'admin',
  ) {
    const existing = await this.getOne(id);
    if (existing.status !== 'failed') {
      throw new ConflictException('Only failed orders can be refunded');
    }
    assertSupplierSettled(existing, input);

    const paid = Number(existing.amount) || 0;
    const amount = input.amount ?? paid;
    if (amount <= 0 || amount > paid) {
      throw new BadRequestException(
        'Refund must be more than 0 and at most the paid amount',
      );
    }

    const now = new Date().toISOString();
    const reference = input.reference?.trim() || null;
    const { data, error } = await this.updateUnchanged(existing, {
      refund_status: 'refunded',
      refund_amount: amount,
      account_login_enc: null,
      refund_reference: reference,
      refunded_at: now,
      refunded_by: adminId,
      updated_at: now,
    })
      .in('refund_status', ['none', 'pending'])
      .select()
      .maybeSingle();

    if (error) this.fail('Refund order', error);
    if (!data) throw new ConflictException('Order has already been refunded');

    await this.audit({
      orderId: id,
      action: 'order_refunded',
      actorId: adminId,
      actorRole,
      fromStatus: 'failed',
      toStatus: 'failed',
      metadata: {
        amount,
        reference,
        ...(input.supplierChecked ? { supplierChecked: true } : {}),
      },
    });
    await this.notifyCustomer(
      'refunded',
      data,
      `${amount} BDT${reference ? ` (transaction ${reference})` : ''}`,
    );

    return data;
  }
}
