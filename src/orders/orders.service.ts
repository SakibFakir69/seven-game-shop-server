import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  InternalServerErrorException,
  Logger,
  Optional,
} from '@nestjs/common';

import { randomBytes } from 'node:crypto';
import { SupabaseService } from '../supabase/supabase.service.js';
import { SupplierOrdersService } from '../pricing/supplier-orders.service.js';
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
}

interface AuditInput {
  orderId: string;
  action: string;
  actorId?: string | null;
  actorRole?: 'admin' | 'customer' | 'system';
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

@Injectable()
export class OrderService {
  private readonly logger = new Logger(OrderService.name);

  constructor(
    private readonly supabase: SupabaseService,
    @Optional() private readonly supplierOrders?: SupplierOrdersService,
  ) {}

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
        'id, game_id, name, price, selling_price, is_active, is_published, supplier_available, supplier_id, supplier_product_id, supplier_product_key, supplier_price, supplier_currency, exchange_rate, profit_margin, pricing_mode, games(id, name, is_active, is_published, requires_uid, requires_server_id)',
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
    if (Number(data.selling_price) <= 0) {
      throw new BadRequestException('Package price is not configured');
    }

    const game: any = data.games;
    if (!game || game.is_active === false || game.is_published === false) {
      throw new BadRequestException('Game is not available');
    }
    if (game.requires_uid && !dto.playerId?.trim()) {
      throw new BadRequestException('Player UID is required for this game');
    }
    if (game.requires_server_id && !dto.serverId?.trim()) {
      throw new BadRequestException('Server ID is required for this game');
    }

    return {
      gameId: game.id ?? data.game_id,
      packageId: data.id,
      gameName: game.name,
      packageName: data.name,
      price: Number(data.selling_price),
      // Supplier cost comes from the package.
      costPrice: data.price === null ? null : Number(data.price),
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
    };
  }

  /** Step 1: customer confirms what they're buying -> pending order + payment instructions */
  async createPending(dto: CreateOrderDto, userId: string) {
    const product = await this.resolveOrderProduct(dto);
    // Defensive clamp: class-validator already enforces 1-50, but this keeps
    // the stored totals sane if the service is ever called directly.
    const quantity = Math.min(Math.max(Math.trunc(dto.quantity ?? 1), 1), 50);
    const totalAmount = product.price * quantity;
    const totalCost =
      product.costPrice === null ? null : product.costPrice * quantity;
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
        player_id: dto.playerId?.trim() ?? null,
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
          verifiedUsername: dto.verifiedUsername ?? null,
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
      amount: Number(data.amount),
      status: data.status,
    };
  }

  /** Step 2: customer sends money, then submits the transaction ID */
  async submitPayment(id: string, dto: SubmitPaymentDto, userId: string) {
    const trxId = dto.trxId.trim();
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
        'Order not found or payment already submitted',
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
        'id, order_number, status, product_name, player_id, quantity, amount, currency, payment_method, payment_id, sender_number, game_id, package_id, notes, created_at, updated_at, completed_at, refund_status, refund_amount, refunded_at',
      )
      .eq('id', id)
      .eq('user_id', userId)
      .maybeSingle();

    if (error) this.fail('Fetch order', error);
    if (!data) throw new NotFoundException('Order not found');

    return data;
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
        'id, order_number, status, product_name, player_id, quantity, amount, currency, payment_method, payment_id, sender_number, game_id, package_id, notes, created_at, updated_at, completed_at, refund_status, refund_amount, refunded_at',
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
      data: data ?? [],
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
   * Admin confirms the trxId is real against the bKash/Nagad statement.
   * Atomic: only an order whose payment was submitted can be confirmed.
   */
  async confirm(id: string, adminId: string) {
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
      actorRole: 'admin',
      fromStatus: 'submitted',
      toStatus: 'confirmed',
      metadata: { paymentMethod: data.payment_method, trxId: data.payment_id },
    });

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
      try {
        const result = await this.supplierOrders.submitForOrder(id, adminId);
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
      }
    }

    return supplierResult
      ? { ...latest, supplier_result: supplierResult }
      : latest;
  }

  /** Admin rejects: trxId is fake/wrong/doesn't match the amount */
  async reject(id: string, adminId: string, reason?: string) {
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
      actorRole: 'admin',
      fromStatus: existing.status,
      toStatus: 'rejected',
      metadata: {
        reason: rejectionReason,
        paymentMethod: existing.payment_method,
        trxId: existing.payment_id,
      },
    });

    return data;
  }

  /** Admin has manually topped up the player's account -> mark delivered. */
  async markDelivered(id: string, adminId: string) {
    await this.getOne(id);

    const now = new Date().toISOString();
    const { data, error } = await this.supabase.client
      .from('orders')
      .update({
        status: 'delivered',
        completed_at: now,
        updated_at: now,
      })
      .eq('id', id)
      .eq('status', 'confirmed')
      .select()
      .maybeSingle();

    if (error) this.fail('Deliver order', error);
    if (!data) {
      const current = await this.getOne(id);
      if (current.status !== 'confirmed') {
        throw new ConflictException('Payment must be confirmed first');
      }
      throw new ConflictException('Already marked as delivered/failed');
    }

    await this.audit({
      orderId: id,
      action: 'order_delivered',
      actorId: adminId,
      actorRole: 'admin',
      fromStatus: 'confirmed',
      toStatus: 'delivered',
    });

    return data;
  }

  /** Admin couldn't complete the manual top-up */
  async markFailed(id: string, adminId: string, reason?: string) {
    const existing = await this.getOne(id);
    const failureReason = reason?.trim() || 'Could not complete top-up';
    const notes = {
      ...parseNotes(existing.notes),
      failureReason,
      failedBy: adminId,
    };

    const { data, error } = await this.supabase.client
      .from('orders')
      .update({
        status: 'failed',
        // Confirmed orders are paid, so the money is owed back.
        refund_status: 'pending',
        notes: JSON.stringify(notes),
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('status', 'confirmed')
      .select()
      .maybeSingle();

    if (error) this.fail('Fail order', error);
    if (!data) {
      if (existing.status !== 'confirmed') {
        throw new ConflictException('Payment must be confirmed first');
      }
      throw new ConflictException('Already processed');
    }

    await this.audit({
      orderId: id,
      action: 'order_failed',
      actorId: adminId,
      actorRole: 'admin',
      fromStatus: 'confirmed',
      toStatus: 'failed',
      metadata: { reason: failureReason },
    });

    return data;
  }

  /**
   * Admin has sent the money back for a failed order. This only records the
   * refund; the transfer itself happens outside the system.
   */
  async markRefunded(
    id: string,
    adminId: string,
    input: { amount?: number; reference?: string } = {},
  ) {
    const existing = await this.getOne(id);
    if (existing.status !== 'failed') {
      throw new ConflictException('Only failed orders can be refunded');
    }
    if (
      existing.supplier_order_id &&
      !['failed', 'partially_delivered', 'partially_failed'].includes(
        existing.supplier_status,
      )
    ) {
      throw new ConflictException(
        `Supplier order is '${existing.supplier_status}'; sync it before refunding`,
      );
    }

    const paid = Number(existing.amount) || 0;
    const amount = input.amount ?? paid;
    if (amount <= 0 || amount > paid) {
      throw new BadRequestException(
        'Refund must be more than 0 and at most the paid amount',
      );
    }

    const now = new Date().toISOString();
    const reference = input.reference?.trim() || null;
    const { data, error } = await this.supabase.client
      .from('orders')
      .update({
        refund_status: 'refunded',
        refund_amount: amount,
        refund_reference: reference,
        refunded_at: now,
        refunded_by: adminId,
        updated_at: now,
      })
      .eq('id', id)
      .eq('status', 'failed')
      .in('refund_status', ['none', 'pending'])
      .select()
      .maybeSingle();

    if (error) this.fail('Refund order', error);
    if (!data) throw new ConflictException('Order has already been refunded');

    await this.audit({
      orderId: id,
      action: 'order_refunded',
      actorId: adminId,
      actorRole: 'admin',
      fromStatus: 'failed',
      toStatus: 'failed',
      metadata: { amount, reference },
    });

    return data;
  }
}
