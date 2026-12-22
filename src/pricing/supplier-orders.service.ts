import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';

import { NotificationsService } from '../notifications/notifications.service.js';
import { orderNotification } from '../notifications/order-messages.js';
import { decryptAccountLogin } from '../common/account-login.js';
import { deliveryOf } from '../orders/order-delivery.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import {
  RechargeGamesApiError,
  RechargeGamesClient,
  type RechargeGamesBatchResult,
  type RechargeGamesOrder,
} from './rechargegames.client.js';

type SupplierActorRole = 'admin' | 'super_admin' | 'customer' | 'system';

interface SupplierAuditInput {
  orderId: string;
  action: string;
  actorId?: string | null;
  actorRole?: SupplierActorRole;
  fromStatus?: string | null;
  toStatus?: string | null;
  metadata?: Record<string, unknown>;
}

function parseObject(value: unknown): Record<string, any> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, any>;
  }
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, any>;
      }
    } catch {
      // ignore
    }
  }
  return {};
}

function asOrderIds(order: any): string[] {
  const fromColumn = Array.isArray(order?.supplier_order_ids)
    ? order.supplier_order_ids.filter((id: unknown) => typeof id === 'string' && id)
    : [];
  if (fromColumn.length > 0) return fromColumn;
  return order?.supplier_order_id ? [String(order.supplier_order_id)] : [];
}

function extractResponse(
  response: RechargeGamesBatchResult | null | undefined,
): {
  orders: RechargeGamesOrder[];
  errors: string[];
  /** Parts the supplier refused to create, so they will never be delivered. */
  failedParts: number;
  summary?: { created?: number; existing?: number; failed?: number };
} {
  if (!response || typeof response !== 'object') {
    return {
      orders: [],
      errors: ['Empty response from RechargeGames'],
      failedParts: 0,
    };
  }
  if (response.results && Array.isArray(response.results)) {
    const orders: RechargeGamesOrder[] = [];
    const errors: string[] = [];
    for (const row of response.results) {
      if (row?.order?.order_id) {
        orders.push(row.order);
      } else if (row?.error) {
        errors.push(row.error.message || row.error.code || 'Supplier order failed');
      }
    }
    return {
      orders,
      errors,
      failedParts: response.results.length - orders.length,
      summary: response.summary,
    };
  }
  if (response.order_id) {
    return {
      orders: [response as unknown as RechargeGamesOrder],
      errors: [],
      failedParts: 0,
    };
  }
  return {
    orders: [],
    errors: ['RechargeGames did not return an order id'],
    failedParts: 0,
  };
}

/**
 * First attempt uses the plain order number; a retry after a confirmed
 * supplier failure needs a new ref, otherwise the supplier returns the old
 * failed order.
 */
function buyerRef(order: any): string {
  const attempt = Number(order.supplier_attempt) || 1;
  return attempt > 1
    ? `${order.order_number}-R${attempt}`
    : String(order.order_number);
}

/**
 * Stored while a submit is running. It stays when the outcome is unknown (a
 * timeout or crash), because the supplier may have accepted the order.
 */
export const SUPPLIER_SUBMITTING = 'submitting';
/** How long a running submit blocks another one for the same order. */
const SUBMIT_LOCK_MS = 2 * 60_000;

/** True when the supplier answered and clearly did not create the order. */
function wasRefused(error: unknown): boolean {
  return (
    error instanceof RechargeGamesApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 409
  );
}

@Injectable()
export class SupplierOrdersService {

  /** Top-ups need a player ID; gift cards (games without one) do not. */
  private async gameNeedsPlayerId(gameId: string | null | undefined): Promise<boolean> {
    if (!gameId) return true;
    const { data } = await this.supabase.client
      .from('games')
      .select('requires_uid')
      .eq('id', gameId)
      .maybeSingle();
    return data?.requires_uid !== false;
  }
  private readonly logger = new Logger(SupplierOrdersService.name);

  constructor(
    private readonly supabase: SupabaseService,
    private readonly recharge: RechargeGamesClient,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private async audit(input: SupplierAuditInput): Promise<void> {
    const { error } = await this.supabase.client
      .from('order_audit_logs')
      .insert({
        order_id: input.orderId,
        action: input.action,
        actor_id: input.actorId ?? null,
        actor_role: input.actorRole ?? 'system',
        from_status: input.fromStatus ?? null,
        to_status: input.toStatus ?? null,
        metadata: input.metadata ?? {},
      });
    if (error) {
      this.logger.warn(
        `Supplier audit log failed for order ${input.orderId}: ${error.message}`,
      );
    }
  }

  private async getSupplierId(): Promise<string | null> {
    const { data } = await this.supabase.client
      .from('suppliers')
      .select('id')
      .eq('slug', 'rechargegames')
      .maybeSingle();
    return data?.id ?? null;
  }

  private async loadOrder(orderId: string): Promise<any> {
    const { data, error } = await this.supabase.client
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .maybeSingle();
    if (error) throw new BadRequestException('Unable to load order');
    if (!data) throw new NotFoundException('Order not found');
    return data;
  }

  private async findOrderBySupplierOrderId(
    supplierOrderId: string,
  ): Promise<any | null> {
    const primary = await this.supabase.client
      .from('orders')
      .select('*')
      .eq('supplier_order_id', supplierOrderId)
      .maybeSingle();
    if (primary.error) {
      this.updateFailed('Lookup order by supplier id', primary.error);
    }
    if (primary.data) return primary.data;

    // `contains()` serializes JS arrays as Postgres `{...}` literals, which
    // PostgREST rejects for jsonb columns. Use an explicit JSON array filter.
    const secondary = await this.supabase.client
      .from('orders')
      .select('*')
      .filter('supplier_order_ids', 'cs', JSON.stringify([supplierOrderId]))
      .limit(1)
      .maybeSingle();
    if (secondary.error) {
      this.updateFailed('Lookup order by supplier id array', secondary.error);
    }
    return secondary.data ?? null;
  }

  private supplierError(error: unknown): string {
    if (error instanceof RechargeGamesApiError) return error.message;
    if (error instanceof Error) return error.message;
    return String(error);
  }

  /**
   * Submit a confirmed order to RechargeGames. Safe to call repeatedly: when a
   * supplier order already exists this is a no-op, and buyer_ref is stable per
   * attempt so a retry after a timeout returns the existing supplier order.
   */
  async submitForOrder(
    orderId: string,
    actorId?: string | null,
    actorRole?: SupplierActorRole,
  ) {
    const order = await this.loadOrder(orderId);

    if (order.supplier_order_id) {
      return {
        submitted: true,
        alreadySubmitted: true,
        supplierOrderIds: asOrderIds(order),
        supplierStatus: order.supplier_status ?? 'pending',
        order,
      };
    }

    if (!order.supplier_id || !order.supplier_product_key) {
      throw new BadRequestException(
        'This order is not linked to a supplier product, so it must be fulfilled manually.',
      );
    }
    if (order.status !== 'confirmed') {
      throw new ConflictException(
        'Order must be confirmed before submitting the supplier top-up.',
      );
    }
    // Gift cards and subscriptions need no player ID.
    const delivery = deliveryOf(order);
    if (
      delivery !== 'account' &&
      !order.player_id &&
      (await this.gameNeedsPlayerId(order.game_id))
    ) {
      throw new BadRequestException('Order has no player ID for supplier top-up.');
    }
    // Subscriptions carry the customer's account login, stored encrypted.
    const login = delivery === 'account' ? decryptAccountLogin(order.account_login_enc) : null;
    if (delivery === 'account' && !login) {
      throw new BadRequestException(
        'The account login for this subscription is missing, so it cannot be sent. Refund the order and ask the customer to order again.',
      );
    }
    if (!this.recharge.isConfigured()) {
      throw new BadRequestException(
        'RechargeGames API key is not configured on the server. Set RECHARGEGAME_API_KEY before submitting orders.',
      );
    }

    const snapshot = parseObject(order.pricing_snapshot);
    const notes = parseObject(order.notes);
    let packageName: string =
      typeof snapshot.packageName === 'string' && snapshot.packageName
        ? snapshot.packageName
        : String(order.product_name ?? '');

    if (order.package_id) {
      const { data: pkg } = await this.supabase.client
        .from('packages')
        .select('name, supplier_available')
        .eq('id', order.package_id)
        .maybeSingle();
      if (pkg?.name) packageName = pkg.name;
      if (pkg?.supplier_available === false) {
        // Still allow the attempt — the supplier API is authoritative.
        this.logger.warn(
          `Order ${order.order_number} package is flagged unavailable; submitting anyway.`,
        );
      }
    }

    const quantity = Math.min(
      Math.max(Math.trunc(Number(order.quantity) || 1), 1),
      999,
    );
    const payload = {
      product: packageName,
      product_key: String(order.supplier_product_key),
      player_id: order.player_id ? String(order.player_id) : undefined,
      account_email: login?.email,
      account_password: login?.password,
      server_id:
        notes.serverId !== undefined && notes.serverId !== null && String(notes.serverId).trim()
          ? String(notes.serverId).trim()
          : undefined,
      quantity,
      buyer_ref: buyerRef(order),
      note: `Seven Game Shop order ${order.order_number}`,
      extra: { orderId: order.id, orderNumber: order.order_number },
      test: /^(1|true|yes)$/i.test(process.env.RECHARGEGAME_TEST_MODE ?? ''),
    };

    // Another submit for this order may be waiting on the supplier right now
    // (for example the automatic one after confirm). Sending a second one
    // could top the player up twice.
    if (
      order.supplier_status === SUPPLIER_SUBMITTING &&
      order.supplier_updated_at &&
      Date.now() - new Date(order.supplier_updated_at).getTime() < SUBMIT_LOCK_MS
    ) {
      throw new ConflictException(
        'This order is being sent to the supplier right now. Wait a minute, then sync it.',
      );
    }

    // Compare-and-set on what was just read, so only one request wins.
    let claim = this.supabase.client
      .from('orders')
      .update({
        supplier_status: SUPPLIER_SUBMITTING,
        supplier_updated_at: new Date().toISOString(),
      })
      .eq('id', order.id)
      .eq('status', 'confirmed')
      .is('supplier_order_id', null);
    claim = order.supplier_status
      ? claim.eq('supplier_status', order.supplier_status)
      : claim.is('supplier_status', null);
    claim = order.supplier_updated_at
      ? claim.eq('supplier_updated_at', order.supplier_updated_at)
      : claim.is('supplier_updated_at', null);
    const marked = await claim.select('id').maybeSingle();
    if (marked.error) this.updateFailed('Start supplier submit', marked.error);
    if (!marked.data) {
      throw new ConflictException(
        'This order was just changed or is already being sent to the supplier. Reload it.',
      );
    }

    let response: RechargeGamesBatchResult;
    try {
      response = await this.recharge.createOrder(payload);
    } catch (error) {
      if (wasRefused(error)) await this.clearSubmitting(order);
      const message = this.supplierError(error);
      await this.audit({
        orderId: order.id,
        action: 'supplier_order_failed',
        actorId: actorId ?? null,
        actorRole: actorRole ?? (actorId ? 'admin' : 'system'),
        metadata: {
          stage: 'submit',
          error: message,
          code: error instanceof RechargeGamesApiError ? error.code : undefined,
          httpStatus:
            error instanceof RechargeGamesApiError ? error.status : undefined,
        },
      });
      throw new BadRequestException(`RechargeGames order failed: ${message}`);
    }

    const parsed = extractResponse(response);
    const supplierOrders = parsed.orders;
    const supplierOrderIds = supplierOrders
      .map((o) => String(o.order_id))
      .filter(Boolean);

    if (supplierOrderIds.length === 0) {
      const message =
        parsed.errors.join('; ') || 'RechargeGames did not create an order';
      if (parsed.failedParts > 0) await this.clearSubmitting(order);
      await this.audit({
        orderId: order.id,
        action: 'supplier_order_failed',
        actorId: actorId ?? null,
        actorRole: actorRole ?? (actorId ? 'admin' : 'system'),
        metadata: { stage: 'submit', error: message, errors: parsed.errors },
      });
      throw new BadRequestException(`RechargeGames order failed: ${message}`);
    }

    const statuses = supplierOrders.map((o) =>
      String(o.status ?? 'pending').toLowerCase(),
    );
    const supplierStatus = statuses.every((s) => s === 'delivered')
      ? parsed.failedParts > 0
        ? 'partially_delivered'
        : 'delivered'
      : statuses.every((s) => s === 'failed')
        ? 'failed'
        : statuses.every((s) => s === 'delivered' || s === 'failed')
          ? 'partially_delivered'
          : 'pending';

    const now = new Date().toISOString();
    const update: Record<string, unknown> = {
      supplier_id: order.supplier_id,
      supplier_order_id: supplierOrderIds[0],
      supplier_order_ids: supplierOrderIds,
      supplier_failed_parts: parsed.failedParts,
      supplier_status: supplierStatus,
      supplier_submitted_at: now,
      supplier_updated_at: now,
      updated_at: now,
      supplier_failure_reason:
        parsed.errors.length > 0 ? parsed.errors.join('; ').slice(0, 1000) : null,
    };

    let updated: any;
    const updateResult = await this.supabase.client
      .from('orders')
      .update(update)
      .eq('id', order.id)
      .is('supplier_order_id', null)
      .select('*')
      .maybeSingle();
    if (!updateResult.error && !updateResult.data) {
      // A webhook linked (and possibly finished) the order in the meantime.
      const current = await this.loadOrder(order.id);
      return {
        submitted: true,
        alreadySubmitted: true,
        supplierOrderIds: asOrderIds(current),
        supplierStatus: current.supplier_status ?? 'pending',
        order: current,
      };
    }
    if (updateResult.error) {
      this.logger.error(
        `Failed to store supplier order for ${order.order_number}: ${updateResult.error.message}`,
      );
      throw new BadRequestException(
        'Supplier order was created but could not be saved. Retry confirmation safely — the same buyer_ref will return the existing order.',
      );
    }
    updated = updateResult.data;

    await this.audit({
      orderId: order.id,
      action: 'supplier_order_submitted',
      actorId: actorId ?? null,
      actorRole: actorRole ?? (actorId ? 'admin' : 'system'),
      metadata: {
        supplierOrderIds,
        supplierStatus,
        created: parsed.summary?.created,
        existing: parsed.summary?.existing,
        failed: parsed.summary?.failed,
        errors: parsed.errors,
        testMode: payload.test === true,
      },
    });

    // A test/small order may already be terminal in the create response;
    // otherwise the webhook (or status sync) finishes it.
    if (supplierStatus === 'delivered') {
      updated = await this.applyFinalSupplierState(
        updated,
        'delivered',
        supplierOrders[0],
        { source: 'submit_response', actorId, actorRole },
      );
    } else if (supplierStatus === 'failed') {
      updated = await this.applyFinalSupplierState(
        updated,
        'failed',
        supplierOrders[0],
        { source: 'submit_response', actorId, actorRole },
      );
    }

    updated = await this.replayPendingEvents(updated, supplierOrderIds);

    return {
      submitted: true,
      alreadySubmitted: false,
      supplierOrderIds,
      supplierStatus,
      errors: parsed.errors,
      order: updated,
    };
  }

  /** Only clears a marker set by this attempt, never an older unknown one. */
  private async clearSubmitting(order: any): Promise<void> {
    if (order.supplier_status === SUPPLIER_SUBMITTING) return;
    const { error } = await this.supabase.client
      .from('orders')
      .update({ supplier_status: order.supplier_status ?? null })
      .eq('id', order.id)
      .eq('supplier_status', SUPPLIER_SUBMITTING)
      .is('supplier_order_id', null);
    if (error) {
      this.logger.warn(
        `Unable to clear submit marker for ${order.order_number}: ${error.message}`,
      );
    }
  }

  /**
   * Find and link an order whose submit timed out, using the buyer_ref we sent.
   * Multi-part orders are left for an admin resubmit, which returns every part;
   * one webhook alone cannot tell us the other supplier order ids.
   */
  private async linkOrderByBuyerRef(
    supplierOrderId: string,
    data: Partial<RechargeGamesOrder>,
  ): Promise<any | null> {
    let ref = data.buyer_ref;
    if (!ref) {
      try {
        ref = (await this.recharge.getOrder(supplierOrderId))?.buyer_ref;
      } catch (error) {
        this.logger.warn(
          `Unable to look up supplier order ${supplierOrderId}: ${this.supplierError(error)}`,
        );
      }
    }
    const match = /^(.+?)(?:-R(\d+))?$/.exec(String(ref ?? '').trim());
    if (!match) return null;

    const { data: order, error } = await this.supabase.client
      .from('orders')
      .select('*')
      .eq('order_number', match[1])
      .maybeSingle();
    if (error) this.updateFailed('Lookup order by buyer_ref', error);
    if (
      !order ||
      order.supplier_order_id ||
      !order.supplier_product_key ||
      Number(order.quantity) !== 1 ||
      buyerRef(order) !== ref
    ) {
      return null;
    }

    const now = new Date().toISOString();
    const linked = await this.supabase.client
      .from('orders')
      .update({
        supplier_order_id: supplierOrderId,
        supplier_order_ids: [supplierOrderId],
        supplier_status: 'pending',
        supplier_submitted_at: order.supplier_submitted_at ?? now,
        supplier_updated_at: now,
        updated_at: now,
      })
      .eq('id', order.id)
      .is('supplier_order_id', null)
      .select('*')
      .maybeSingle();
    if (linked.error || !linked.data) {
      this.updateFailed('Link supplier order', linked.error);
    }
    await this.audit({
      orderId: order.id,
      action: 'supplier_order_linked',
      metadata: { supplierOrderId, buyerRef: ref, source: 'webhook' },
    });
    return linked.data;
  }

  /**
   * Apply webhooks that arrived before the supplier order id was stored.
   * Events are recorded before the order lookup, so every such event is
   * either visible here or finds the order itself.
   */
  private async replayPendingEvents(
    order: any,
    supplierOrderIds: string[],
  ): Promise<any> {
    const { data, error } = await this.supabase.client
      .from('supplier_webhook_events')
      .select('id, event_type, supplier_order_id, payload, processed_at')
      .in('supplier_order_id', supplierOrderIds);
    if (error) {
      this.logger.error(
        `Unable to check early webhooks for ${order.order_number}: ${error.message}`,
      );
      return order;
    }

    let current = order;
    for (const row of data ?? []) {
      if (row.processed_at) continue;
      current = await this.applySupplierEvent(
        current,
        row.event_type === 'order.delivered' ? 'delivered' : 'failed',
        parseObject(parseObject(row.payload).data),
      );
      await this.markEventProcessed(row.id, order.id);
    }
    return current;
  }

  private async markEventProcessed(
    eventId: string,
    orderId: string,
  ): Promise<void> {
    const { error } = await this.supabase.client
      .from('supplier_webhook_events')
      .update({ order_id: orderId, processed_at: new Date().toISOString() })
      .eq('id', eventId);
    // Not fatal: applying the same event again is a no-op.
    if (error) {
      this.logger.warn(
        `Unable to mark webhook ${eventId} processed: ${error.message}`,
      );
    }
  }

  private async countDistinctEventParts(
    supplierOrderIds: string[],
    eventTypes: Array<'order.delivered' | 'order.failed'>,
  ): Promise<number> {
    const { data, error } = await this.supabase.client
      .from('supplier_webhook_events')
      .select('supplier_order_id')
      .in('event_type', eventTypes)
      .in('supplier_order_id', supplierOrderIds);
    if (error) this.updateFailed('Count webhook parts', error);
    return new Set(
      (data ?? [])
        .map((row: any) => row.supplier_order_id)
        .filter(Boolean),
    ).size;
  }

  /** 503 makes the supplier redeliver the webhook (and an admin try again). */
  private updateFailed(action: string, error?: { message: string } | null): never {
    this.logger.error(
      `${action} failed: ${error?.message ?? 'order changed concurrently'}`,
    );
    throw new ServiceUnavailableException(
      'Unable to update the order right now. Please try again.',
    );
  }

  private async applyFinalSupplierState(
    order: any,
    finalStatus: 'delivered' | 'failed',
    data: Partial<RechargeGamesOrder> | null | undefined,
    options: {
      actorId?: string | null;
      source?: string;
      actorRole?: SupplierActorRole;
    } = {},
  ): Promise<any> {
    const now = new Date().toISOString();

    const fromStatus = order.status;

    if (finalStatus === 'delivered') {
      const deliveryNote =
        typeof data?.delivery_note === 'string' ? data.delivery_note : null;
      const update: Record<string, unknown> = {
        supplier_status: 'delivered',
        supplier_updated_at: now,
        updated_at: now,
      };
      // An order sent in parts reports each part's codes separately: keep all.
      const merged = mergeDeliveryNotes(order.supplier_delivery_note, deliveryNote);
      if (merged) update.supplier_delivery_note = merged;
      // The account login is no longer needed once delivered.
      if (order.account_login_enc) update.account_login_enc = null;

      // Never upgrade a failed or rejected order automatically — those are
      // terminal states reached deliberately (manual rejection) or already
      // reported as failed by the supplier. A late/duplicate 'delivered'
      // event for one of these is a conflict to flag, not auto-apply.
      const canDeliver =
        order.status === 'confirmed' ||
        order.status === 'submitted' ||
        order.status === 'pending';
      if (canDeliver) {
        update.status = 'delivered';
        update.completed_at = order.completed_at ?? now;
        if (order.supplier_failure_reason) update.supplier_failure_reason = null;
      }

      const { data: updated, error } = await this.supabase.client
        .from('orders')
        .update(update)
        .eq('id', order.id)
        .eq('status', fromStatus)
        .select('*')
        .maybeSingle();
      if (error || !updated) this.updateFailed('Mark order delivered', error);
      if (updated.status !== fromStatus) {
        await this.notifications?.notifyUser(
          updated.user_id,
          orderNotification('delivered', updated),
        );
      }

      const changed =
        fromStatus !== updated?.status || order.supplier_status !== 'delivered';
      if (changed) {
        await this.audit({
          orderId: order.id,
          action: 'supplier_order_delivered',
          actorId: options.actorId ?? null,
          actorRole:
            options.actorRole ?? (options.actorId ? 'admin' : 'system'),
          fromStatus,
          toStatus: updated?.status ?? fromStatus,
          metadata: {
            supplierOrderId: data?.order_id ?? order.supplier_order_id,
            deliveryNotePresent: Boolean(deliveryNote),
            test: data?.test ?? false,
            source: options.source ?? 'webhook',
          },
        });
      }

      if (!canDeliver && (fromStatus === 'failed' || fromStatus === 'rejected')) {
        this.logger.warn(
          `Order ${order.id}: received 'delivered' from supplier but order.status is already '${fromStatus}'. Not overwriting status; flagged for review.`,
        );
        await this.audit({
          orderId: order.id,
          action: 'supplier_order_delivered_conflict',
          actorId: options.actorId ?? null,
          actorRole:
            options.actorRole ?? (options.actorId ? 'admin' : 'system'),
          fromStatus,
          toStatus: fromStatus,
          metadata: {
            supplierOrderId: data?.order_id ?? order.supplier_order_id,
            deliveryNotePresent: Boolean(deliveryNote),
            test: data?.test ?? false,
            source: options.source ?? 'webhook',
          },
        });
      }

      return updated ?? order;
    }

    // failed
    const failureReason =
      typeof data?.failure_reason === 'string' && data.failure_reason
        ? data.failure_reason
        : 'Supplier could not fulfil this order';
    const update: Record<string, unknown> = {
      supplier_status: 'failed',
      supplier_failure_reason: failureReason.slice(0, 1000),
      supplier_updated_at: now,
      updated_at: now,
    };
    // Never downgrade a delivered or rejected order automatically.
    const canFail =
      order.status === 'confirmed' ||
      order.status === 'submitted' ||
      order.status === 'failed';
    if (canFail) {
      update.status = 'failed';
      // The customer has already paid, so the money is owed back.
      if (fromStatus !== 'failed') update.refund_status = 'pending';
    }

    const { data: updated, error } = await this.supabase.client
      .from('orders')
      .update(update)
      .eq('id', order.id)
      .eq('status', fromStatus)
      .select('*')
      .maybeSingle();
    if (error || !updated) this.updateFailed('Mark order failed', error);
    // Supplier failures are never sent to the customer; an admin retries or
    // refunds the order, and the customer is told about that instead.

    const changed =
      order.supplier_status !== 'failed' ||
      (canFail && fromStatus !== 'failed');
    if (changed) {
      await this.audit({
        orderId: order.id,
        action: 'supplier_order_failed',
        actorId: options.actorId ?? null,
        actorRole:
          options.actorRole ?? (options.actorId ? 'admin' : 'system'),
        fromStatus,
        toStatus: updated?.status ?? fromStatus,
        metadata: {
          supplierOrderId: data?.order_id ?? order.supplier_order_id,
          failureReason,
          source: options.source ?? 'webhook',
        },
      });
    }

    if (!canFail && fromStatus === 'delivered') {
      this.logger.warn(
        `Order ${order.id}: received 'failed' from supplier but order.status is already 'delivered'. Not overwriting status; flagged for review.`,
      );
      await this.audit({
        orderId: order.id,
        action: 'supplier_order_failed_conflict',
        actorId: options.actorId ?? null,
        actorRole:
          options.actorRole ?? (options.actorId ? 'admin' : 'system'),
        fromStatus,
        toStatus: fromStatus,
        metadata: {
          supplierOrderId: data?.order_id ?? order.supplier_order_id,
          failureReason,
          source: options.source ?? 'webhook',
        },
      });
    }

    return updated ?? order;
  }

  private async applyPartialProgress(
    order: any,
    status: 'partially_delivered' | 'partially_failed',
    data: Partial<RechargeGamesOrder> | null | undefined,
    allPartsReported: boolean,
  ): Promise<any> {
    const now = new Date().toISOString();
    const update: Record<string, unknown> = {
      // Reaching here with every part reported means a mix of results (or a
      // part that was never created); until then the supplier is still working.
      supplier_status: allPartsReported ? 'partially_delivered' : 'pending',
      supplier_updated_at: now,
      updated_at: now,
    };
    if (status === 'partially_failed' && data?.failure_reason) {
      update.supplier_failure_reason = String(data.failure_reason).slice(0, 1000);
    }
    if (status === 'partially_delivered' && data?.delivery_note) {
      update.supplier_delivery_note = mergeDeliveryNotes(
        order.supplier_delivery_note,
        String(data.delivery_note),
      );
    }
    const { data: updated, error } = await this.supabase.client
      .from('orders')
      .update(update)
      .eq('id', order.id)
      .select('*')
      .maybeSingle();
    if (error || !updated) this.updateFailed('Record partial progress', error);
    await this.audit({
      orderId: order.id,
      action:
        status === 'partially_delivered'
          ? 'supplier_order_part_delivered'
          : 'supplier_order_part_failed',
      actorRole: 'system',
      fromStatus: order.status,
      toStatus: order.status,
      metadata: {
        supplierOrderId: data?.order_id ?? null,
        supplierStatus: status,
        failureReason: data?.failure_reason ?? undefined,
      },
    });
    return updated ?? order;
  }

  private async applySupplierEvent(
    order: any,
    status: 'delivered' | 'failed',
    data: Partial<RechargeGamesOrder>,
    source = 'webhook',
  ): Promise<any> {
    const ids = asOrderIds(order);
    // Parts the supplier never created cannot be delivered, so the order must
    // stay open for an admin even when every created part succeeds.
    const missingParts =
      status === 'delivered' && Number(order.supplier_failed_parts) > 0;
    if (ids.length <= 1 && !missingParts) {
      return this.applyFinalSupplierState(order, status, data, { source });
    }

    const eventType =
      status === 'delivered' ? 'order.delivered' : 'order.failed';
    const parts = await this.countDistinctEventParts(ids, [eventType]);
    if (parts >= ids.length && !missingParts) {
      return this.applyFinalSupplierState(order, status, data, { source });
    }
    const reported = await this.countDistinctEventParts(ids, [
      'order.delivered',
      'order.failed',
    ]);
    return this.applyPartialProgress(
      order,
      status === 'delivered' ? 'partially_delivered' : 'partially_failed',
      data,
      reported >= ids.length,
    );
  }

  /**
   * Verify + process a Standard Webhooks event from RechargeGames.
   * Signature verification uses the raw request body.
   */
  async handleWebhook(
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
  ) {
    const verified = this.recharge.verifyWebhook(rawBody, headers);
    if (!verified.valid) {
      throw new UnauthorizedException(
        verified.reason ?? 'Invalid webhook signature',
      );
    }

    let event: any;
    try {
      event = JSON.parse(rawBody);
    } catch {
      throw new BadRequestException('Invalid webhook JSON body');
    }

    const headerId = Array.isArray(headers['webhook-id'])
      ? headers['webhook-id'][0]
      : headers['webhook-id'];
    const eventId = String(event?.id ?? headerId ?? '').trim();
    const eventType = String(event?.type ?? '').trim();
    const data: Partial<RechargeGamesOrder> = parseObject(event?.data);

    if (eventType === 'webhook.test') {
      return { received: true, test: true };
    }
    if (eventType !== 'order.delivered' && eventType !== 'order.failed') {
      return { received: true, ignored: true, type: eventType };
    }

    const supplierOrderId = String(
      data.order_id ?? data.supplier_order_id ?? '',
    ).trim();
    if (!eventId || !supplierOrderId) {
      throw new BadRequestException(
        'Webhook event is missing an event id or supplier order id',
      );
    }

    // Record the event before looking the order up (see replayPendingEvents).
    const supplierId = await this.getSupplierId();
    const eventInsert = await this.supabase.client
      .from('supplier_webhook_events')
      .insert({
        id: eventId,
        supplier_id: supplierId,
        event_type: eventType,
        supplier_order_id: supplierOrderId,
        payload: event,
      });
    if (eventInsert.error) {
      if ((eventInsert.error as any).code !== '23505') {
        this.updateFailed('Record webhook event', eventInsert.error);
      }
      // Seen before: only a duplicate if it was actually applied.
      const existing = await this.supabase.client
        .from('supplier_webhook_events')
        .select('processed_at')
        .eq('id', eventId)
        .maybeSingle();
      if (existing.error) {
        this.updateFailed('Load webhook event', existing.error);
      }
      if (existing.data?.processed_at) {
        return { received: true, duplicate: true };
      }
    }

    const order =
      (await this.findOrderBySupplierOrderId(supplierOrderId)) ??
      (await this.linkOrderByBuyerRef(supplierOrderId, data));
    if (!order) {
      this.logger.warn(
        `RechargeGames webhook ${eventId} references unknown order ${supplierOrderId}`,
      );
      return { received: true, processed: false, reason: 'order_not_found' };
    }

    const status = eventType === 'order.delivered' ? 'delivered' : 'failed';
    const updated = await this.applySupplierEvent(
      order,
      status,
      data,
    );
    await this.markEventProcessed(eventId, order.id);
    return {
      received: true,
      processed: true,
      orderId: updated?.id ?? order.id,
      status: updated?.status ?? order.status,
      supplierStatus: updated?.supplier_status ?? order.supplier_status,
    };
  }

  /**
   * Admin: send a failed order to the supplier again. The supplier must
   * confirm that every earlier part failed, so a player is never topped up
   * twice.
   */
  async retryFailedOrder(
    orderId: string,
    actorId: string,
    actorRole?: SupplierActorRole,
  ) {
    const order = await this.loadOrder(orderId);
    // A paid order whose supplier top-up failed can be retried whether the
    // shop already marked it failed or it is still confirmed.
    const retryable =
      order.status === 'failed' ||
      (order.status === 'confirmed' && order.supplier_status === 'failed');
    if (!retryable) {
      throw new ConflictException('Only orders the supplier failed can be retried.');
    }
    if (order.refund_status === 'refunded') {
      throw new ConflictException('This order has already been refunded.');
    }
    if (!order.supplier_id || !order.supplier_product_key) {
      throw new BadRequestException(
        'This order is not linked to a supplier product, so it cannot be retried automatically.',
      );
    }
    if (!this.recharge.isConfigured()) {
      throw new BadRequestException(
        'RechargeGames API key is not configured on the server.',
      );
    }

    const previousIds = asOrderIds(order);
    for (const id of previousIds) {
      let status: string;
      try {
        const previous = await this.recharge.getOrder(id);
        status = String(previous.status ?? 'unknown').toLowerCase();
      } catch (error) {
        throw new ServiceUnavailableException(
          `Unable to verify the previous supplier order: ${this.supplierError(error)}`,
        );
      }
      if (status !== 'failed') {
        throw new ConflictException(
          `Supplier order ${id} is '${status}', so retrying could top up the player twice.`,
        );
      }
    }

    // Without a recorded supplier order the last submit may have timed out
    // after succeeding; keeping the same buyer_ref returns that order.
    const attempt = Number(order.supplier_attempt) || 1;
    const nextAttempt = previousIds.length > 0 ? attempt + 1 : attempt;
    const { data, error } = await this.supabase.client
      .from('orders')
      .update({
        status: 'confirmed',
        refund_status: 'none',
        supplier_attempt: nextAttempt,
        supplier_order_id: null,
        supplier_order_ids: [],
        // An unknown earlier submit stays unknown until the supplier answers.
        supplier_status:
          previousIds.length === 0 &&
          order.supplier_status === SUPPLIER_SUBMITTING
            ? SUPPLIER_SUBMITTING
            : null,
        supplier_failed_parts: 0,
        supplier_failure_reason: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', order.id)
      .eq('status', order.status)
      .eq('supplier_attempt', attempt)
      .in('refund_status', ['none', 'pending'])
      .select('*')
      .maybeSingle();
    if (error) this.updateFailed('Reopen order for retry', error);
    if (!data) throw new ConflictException('Order was already processed.');

    await this.audit({
      orderId: order.id,
      action: 'supplier_order_retried',
      actorId,
      actorRole: actorRole ?? 'admin',
      fromStatus: order.status,
      toStatus: 'confirmed',
      metadata: {
        attempt: nextAttempt,
        previousSupplierOrderIds: previousIds,
        previousFailureReason: order.supplier_failure_reason ?? null,
      },
    });

    return this.submitForOrder(order.id, actorId, actorRole);
  }

  /** Poll RechargeGames for the latest status (webhook safety net / retry). */
  async syncOrderStatus(
    orderId: string,
    actorId?: string | null,
    actorRole?: SupplierActorRole,
  ) {
    const order = await this.loadOrder(orderId);
    const ids = asOrderIds(order);
    if (ids.length === 0) {
      throw new BadRequestException(
        'No supplier order has been submitted for this order yet.',
      );
    }
    if (!this.recharge.isConfigured()) {
      throw new BadRequestException(
        'RechargeGames API key is not configured on the server.',
      );
    }

    const parts: RechargeGamesOrder[] = [];
    const errors: string[] = [];
    for (const id of ids) {
      try {
        parts.push(await this.recharge.getOrder(id));
      } catch (error) {
        const message = this.supplierError(error);
        errors.push(`${id}: ${message}`);
        if (error instanceof RechargeGamesApiError && error.status === 404) {
          continue;
        }
      }
    }
    if (parts.length === 0) {
      throw new BadRequestException(
        `Unable to fetch supplier order status${errors.length ? `: ${errors.join('; ')}` : ''}`,
      );
    }

    const statuses = parts.map((p) => String(p.status ?? 'pending').toLowerCase());
    // A part we could not fetch is unknown, not finished.
    const anyPending =
      parts.length < ids.length ||
      statuses.some((s) => s !== 'delivered' && s !== 'failed');
    const allDelivered =
      !anyPending &&
      statuses.every((s) => s === 'delivered') &&
      !(Number(order.supplier_failed_parts) > 0);
    const allFailed = !anyPending && statuses.every((s) => s === 'failed');

    if (allDelivered) {
      // Every part's codes, not only the first part's.
      const allNotes = parts.map((p) => p.delivery_note).filter(Boolean).join('\n');
      return this.applyFinalSupplierState(order, 'delivered', { ...parts[0], delivery_note: allNotes || parts[0]?.delivery_note }, {
        actorId,
        actorRole,
        source: 'status_sync',
      });
    }
    if (allFailed) {
      return this.applyFinalSupplierState(order, 'failed', parts[0], {
        actorId,
        actorRole,
        source: 'status_sync',
      });
    }

    // Mixed terminal or still pending: keep order confirmed, record progress.
    const now = new Date().toISOString();
    const supplierStatus = anyPending
      ? 'pending'
      : statuses.includes('delivered')
        ? 'partially_delivered'
        : 'partially_failed';
    const update: Record<string, unknown> = {
      supplier_status: supplierStatus,
      supplier_updated_at: now,
      updated_at: now,
    };
    if (parts.some((p) => p.delivery_note)) {
      update.supplier_delivery_note = parts
        .map((p) => p.delivery_note)
        .filter(Boolean)
        .join('\n');
    }
    if (parts.some((p) => p.failure_reason)) {
      update.supplier_failure_reason = parts
        .map((p) => p.failure_reason)
        .filter(Boolean)
        .join('; ')
        .slice(0, 1000);
    }
    const { data: updated, error } = await this.supabase.client
      .from('orders')
      .update(update)
      .eq('id', order.id)
      .select('*')
      .maybeSingle();
    if (error) {
      throw new BadRequestException('Unable to update order supplier status');
    }
    if (supplierStatus !== order.supplier_status) {
      await this.audit({
        orderId: order.id,
        action: 'supplier_order_synced',
        actorId: actorId ?? null,
        actorRole: actorRole ?? (actorId ? 'admin' : 'system'),
        fromStatus: order.status,
        toStatus: updated?.status ?? order.status,
        metadata: {
          supplierStatus,
          errors,
          source: 'status_sync',
        },
      });
    }
    return updated ?? order;
  }
}

/** Joins delivery notes line by line, without repeating a line. */
export function mergeDeliveryNotes(
  existing: string | null | undefined,
  incoming: string | null | undefined,
): string | null {
  const lines: string[] = [];
  for (const note of [existing, incoming]) {
    for (const line of String(note ?? '').split(/\r?\n/)) {
      const value = line.trim();
      if (value && !lines.includes(value)) lines.push(value);
    }
  }
  return lines.length > 0 ? lines.join('\n') : null;
}
