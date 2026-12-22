import { describe, expect, it, vi } from 'vitest';

import { createFakeSupabase, type Row } from '../testing/fake-supabase.js';
import { RechargeGamesApiError, RechargeGamesClient } from './rechargegames.client.js';
import { SupplierOrdersService } from './supplier-orders.service.js';

type FakeDb = {
  suppliers: Row[];
  orders: Row[];
  packages: Row[];
  order_audit_logs: Row[];
  supplier_webhook_events: Row[];
};

function makeDb(orderOverrides: Row = {}): FakeDb {
  return {
    suppliers: [{ id: 'sup-1', slug: 'rechargegames', name: 'RechargeGames' }],
    orders: [
      {
        id: 'order-1',
        order_number: 'SGS-1',
        status: 'confirmed',
        product_name: 'MLBB 86 Diamonds',
        player_id: '123456789',
        quantity: 2,
        notes: JSON.stringify({ serverId: '2001' }),
        package_id: 'pkg-1',
        pricing_snapshot: JSON.stringify({ packageName: '86 Diamonds' }),
        supplier_id: 'sup-1',
        supplier_product_key: 'legends/global/86 diamonds',
        supplier_order_id: null,
        supplier_order_ids: [],
        supplier_status: null,
        supplier_submitted_at: null,
        supplier_updated_at: null,
        supplier_failed_parts: 0,
        supplier_attempt: 1,
        refund_status: 'none',
        created_at: '2026-12-20T00:00:00.000Z',
        updated_at: '2026-12-20T00:00:00.000Z',
        ...orderOverrides,
      },
    ],
    packages: [
      {
        id: 'pkg-1',
        name: '86 Diamonds',
        supplier_available: true,
      },
    ],
    order_audit_logs: [],
    supplier_webhook_events: [],
  };
}

function makeRecharge(overrides: Partial<RechargeGamesClient> = {}) {
  return {
    isConfigured: vi.fn(() => true),
    createOrder: vi.fn(),
    getOrder: vi.fn(),
    verifyWebhook: vi.fn(),
    ...overrides,
  } as unknown as RechargeGamesClient & {
    createOrder: ReturnType<typeof vi.fn>;
    getOrder: ReturnType<typeof vi.fn>;
    verifyWebhook: ReturnType<typeof vi.fn>;
  };
}

function makeService(
  orderOverrides: Row = {},
  options: Parameters<typeof createFakeSupabase>[1] = {},
) {
  const db = makeDb(orderOverrides);
  const recharge = makeRecharge();
  const service = new SupplierOrdersService(createFakeSupabase(db, options), recharge);
  return { db, recharge, service };
}

describe('SupplierOrdersService.submitForOrder', () => {
  it('is idempotent when a supplier order already exists', async () => {
    const { db, recharge, service } = makeService({
      supplier_order_id: 'RG-1',
      supplier_order_ids: ['RG-1'],
      supplier_status: 'pending',
    });

    const result = await service.submitForOrder('order-1', 'admin-1');

    expect(result).toMatchObject({
      submitted: true,
      alreadySubmitted: true,
      supplierOrderIds: ['RG-1'],
      supplierStatus: 'pending',
    });
    expect(recharge.createOrder).not.toHaveBeenCalled();
    expect(db.orders[0].supplier_order_id).toBe('RG-1');
  });

  it('submits a confirmed order with stored supplier product key and player/server details', async () => {
    const { db, recharge, service } = makeService();
    recharge.createOrder.mockResolvedValue({
      order_id: 'RG-ORDER-1',
      buyer_ref: 'SGS-1',
      status: 'pending',
    });

    const result = await service.submitForOrder('order-1', 'admin-1');

    expect(recharge.createOrder).toHaveBeenCalledTimes(1);
    const payload = recharge.createOrder.mock.calls[0][0];
    expect(payload).toMatchObject({
      product: '86 Diamonds',
      product_key: 'legends/global/86 diamonds',
      player_id: '123456789',
      server_id: '2001',
      quantity: 2,
      buyer_ref: 'SGS-1',
      test: false,
    });
    expect(payload.extra).toEqual({ orderId: 'order-1', orderNumber: 'SGS-1' });

    expect(result).toMatchObject({
      submitted: true,
      alreadySubmitted: false,
      supplierOrderIds: ['RG-ORDER-1'],
      supplierStatus: 'pending',
    });
    expect(db.orders[0]).toMatchObject({
      supplier_order_id: 'RG-ORDER-1',
      supplier_order_ids: ['RG-ORDER-1'],
      supplier_status: 'pending',
    });
    expect(db.orders[0].supplier_submitted_at).toBeTruthy();
    expect(db.orders[0].status).toBe('confirmed');
    expect(db.order_audit_logs.some((log) => log.action === 'supplier_order_submitted')).toBe(true);
  });

  it('attributes supplier submission to a super admin', async () => {
    const { db, recharge, service } = makeService();
    recharge.createOrder.mockResolvedValue({
      order_id: 'RG-ORDER-3',
      status: 'pending',
    });

    await service.submitForOrder('order-1', 'super-1', 'super_admin');

    expect(db.order_audit_logs).toMatchObject([
      { action: 'supplier_order_submitted', actor_id: 'super-1', actor_role: 'super_admin' },
    ]);
  });

  it('completes the local order immediately when the supplier reports delivered', async () => {
    const { db, recharge, service } = makeService();
    recharge.createOrder.mockResolvedValue({
      order_id: 'RG-ORDER-2',
      status: 'delivered',
      delivery_note: 'Diamonds sent',
    });

    const result = await service.submitForOrder('order-1');

    expect(result.supplierStatus).toBe('delivered');
    expect(db.orders[0].status).toBe('delivered');
    expect(db.orders[0].completed_at).toBeTruthy();
    expect(db.orders[0].supplier_delivery_note).toBe('Diamonds sent');
    expect(db.order_audit_logs.some((log) => log.action === 'supplier_order_delivered')).toBe(true);
  });

  it('sends a gift card order without a player ID and keeps its code', async () => {
    const { db, recharge, service } = makeService({ player_id: null, notes: null, game_id: 'gc', quantity: 1 });
    (db as any).games = [{ id: 'gc', requires_uid: false }];
    recharge.createOrder.mockResolvedValue({ order_id: 'RG-GC', status: 'delivered', delivery_note: 'CODE-123' });

    await service.submitForOrder('order-1');

    const payload = recharge.createOrder.mock.calls[0][0];
    expect(payload.player_id).toBeUndefined();
    expect(db.orders[0]).toMatchObject({ status: 'delivered', supplier_delivery_note: 'CODE-123' });
  });

  it('still refuses a top-up order with no player ID', async () => {
    const { db, recharge, service } = makeService({ player_id: null, game_id: 'ml' });
    (db as any).games = [{ id: 'ml', requires_uid: true }];
    await expect(service.submitForOrder('order-1')).rejects.toThrow(/no player ID/);
    expect(recharge.createOrder).not.toHaveBeenCalled();
  });

  it('rejects orders that are not confirmed or not supplier-linked', async () => {
    const pending = makeService({ status: 'submitted' });
    await expect(pending.service.submitForOrder('order-1')).rejects.toThrow(/confirmed/i);

    const legacy = makeService({ supplier_product_key: null });
    await expect(legacy.service.submitForOrder('order-1')).rejects.toThrow(/manually/i);
  });
});

describe('SupplierOrdersService.handleWebhook', () => {
  const deliveredEvent = JSON.stringify({
    type: 'order.delivered',
    id: 'msg_1',
    data: { order_id: 'RG-1', status: 'delivered', delivery_note: 'Top-up complete' },
  });

  it('rejects invalid signatures before touching the database', async () => {
    const { db, recharge, service } = makeService({
      supplier_order_id: 'RG-1',
      supplier_order_ids: ['RG-1'],
    });
    recharge.verifyWebhook.mockReturnValue({ valid: false, reason: 'Invalid webhook signature' });

    await expect(
      service.handleWebhook(deliveredEvent, {
        'webhook-id': 'msg_1',
        'webhook-timestamp': '1800000000',
        'webhook-signature': 'v1,invalid',
      }),
    ).rejects.toThrow(/Invalid webhook signature/i);
    expect(db.orders[0].status).toBe('confirmed');
    expect(db.supplier_webhook_events).toHaveLength(0);
  });

  it('marks the order delivered on order.delivered and ignores duplicate event ids', async () => {
    const { db, recharge, service } = makeService({
      supplier_order_id: 'RG-1',
      supplier_order_ids: ['RG-1'],
      supplier_status: 'pending',
    });
    recharge.verifyWebhook.mockReturnValue({ valid: true });

    const first = await service.handleWebhook(deliveredEvent, {
      'webhook-id': 'msg_1',
      'webhook-timestamp': '1800000000',
      'webhook-signature': 'v1,valid',
    });
    expect(first).toMatchObject({ received: true, processed: true, status: 'delivered', supplierStatus: 'delivered' });
    expect(db.orders[0].status).toBe('delivered');
    expect(db.orders[0].supplier_delivery_note).toBe('Top-up complete');
    expect(db.orders[0].completed_at).toBeTruthy();

    const duplicate = await service.handleWebhook(deliveredEvent, {
      'webhook-id': 'msg_1',
      'webhook-timestamp': '1800000000',
      'webhook-signature': 'v1,valid',
    });
    expect(duplicate).toEqual({ received: true, duplicate: true });
    expect(db.supplier_webhook_events).toHaveLength(1);
    expect(db.order_audit_logs.filter((log) => log.action === 'supplier_order_delivered')).toHaveLength(1);
  });

  it('marks confirmed orders failed on order.failed but never downgrades a delivered order', async () => {
    const failedEvent = JSON.stringify({
      type: 'order.failed',
      id: 'msg_2',
      data: { order_id: 'RG-1', failure_reason: 'Player ID not found' },
    });
    const confirmed = makeService({
      supplier_order_id: 'RG-1',
      supplier_order_ids: ['RG-1'],
      supplier_status: 'pending',
    });
    confirmed.recharge.verifyWebhook.mockReturnValue({ valid: true });
    await confirmed.service.handleWebhook(failedEvent, { 'webhook-id': 'msg_2' });
    expect(confirmed.db.orders[0].status).toBe('failed');
    expect(confirmed.db.orders[0].supplier_failure_reason).toBe('Player ID not found');

    const delivered = makeService({
      status: 'delivered',
      supplier_order_id: 'RG-1',
      supplier_order_ids: ['RG-1'],
      supplier_status: 'delivered',
    });
    delivered.recharge.verifyWebhook.mockReturnValue({ valid: true });
    await delivered.service.handleWebhook(failedEvent, { 'webhook-id': 'msg_2' });
    expect(delivered.db.orders[0].status).toBe('delivered');
    expect(delivered.db.orders[0].supplier_status).toBe('failed');
  });

  it('handles webhook.test without an order and ignores unknown event types', async () => {
    const { recharge, service } = makeService();
    recharge.verifyWebhook.mockReturnValue({ valid: true });
    await expect(
      service.handleWebhook(JSON.stringify({ type: 'webhook.test', id: 'msg_test' }), {}),
    ).resolves.toEqual({ received: true, test: true });
    await expect(
      service.handleWebhook(JSON.stringify({ type: 'order.created', id: 'msg_x' }), {}),
    ).resolves.toEqual({ received: true, ignored: true, type: 'order.created' });
  });
});

describe('SupplierOrdersService.syncOrderStatus', () => {
  it('delivers the local order when the supplier status endpoint reports delivered', async () => {
    const { db, recharge, service } = makeService({
      supplier_order_id: 'RG-1',
      supplier_order_ids: ['RG-1'],
      supplier_status: 'pending',
    });
    recharge.getOrder.mockResolvedValue({
      order_id: 'RG-1',
      status: 'delivered',
      delivery_note: 'Done',
    });

    const result = await service.syncOrderStatus('order-1', 'admin-1');

    expect(recharge.getOrder).toHaveBeenCalledWith('RG-1');
    expect(result.status).toBe('delivered');
    expect(db.orders[0].status).toBe('delivered');
    expect(db.orders[0].supplier_delivery_note).toBe('Done');
    expect(db.order_audit_logs.some((log) => log.action === 'supplier_order_delivered')).toBe(true);
  });

  it('attributes a status-synced delivery to a super admin', async () => {
    const { db, recharge, service } = makeService({
      supplier_order_id: 'RG-1',
      supplier_order_ids: ['RG-1'],
      supplier_status: 'pending',
    });
    recharge.getOrder.mockResolvedValue({ order_id: 'RG-1', status: 'delivered' });

    await service.syncOrderStatus('order-1', 'super-1', 'super_admin');

    expect(db.order_audit_logs).toMatchObject([
      { action: 'supplier_order_delivered', actor_id: 'super-1', actor_role: 'super_admin' },
    ]);
  });

  it('keeps confirmed orders pending while supplier status is pending', async () => {
    const { db, recharge, service } = makeService({
      supplier_order_id: 'RG-1',
      supplier_order_ids: ['RG-1'],
      supplier_status: 'pending',
    });
    recharge.getOrder.mockResolvedValue({ order_id: 'RG-1', status: 'processing' });

    const result = await service.syncOrderStatus('order-1');

    expect(result.status).toBe('confirmed');
    expect(result.supplier_status).toBe('pending');
    expect(db.orders[0].status).toBe('confirmed');
  });

  it('requires an existing supplier order and configured API key', async () => {
    const noSupplier = makeService({ supplier_order_id: null, supplier_order_ids: [] });
    await expect(noSupplier.service.syncOrderStatus('order-1')).rejects.toThrow(/No supplier order/i);

    const unconfigured = makeService({
      supplier_order_id: 'RG-1',
      supplier_order_ids: ['RG-1'],
    });
    (unconfigured.recharge.isConfigured as any).mockReturnValue(false);
    await expect(unconfigured.service.syncOrderStatus('order-1')).rejects.toThrow(/not configured/i);
  });
});

describe('SupplierOrdersService lost webhook recovery', () => {
  const event = (id: string, orderId = 'RG-1', type = 'order.delivered') =>
    JSON.stringify({ type, id, data: { order_id: orderId } });

  it('processes a redelivered event when the first order update failed', async () => {
    let failing = true;
    const { db, recharge, service } = makeService(
      { supplier_order_id: 'RG-1', supplier_order_ids: ['RG-1'], supplier_status: 'pending' },
      { failOn: (table, mode) => failing && table === 'orders' && mode === 'update' },
    );
    recharge.verifyWebhook.mockReturnValue({ valid: true });

    await expect(service.handleWebhook(event('msg_1'), {})).rejects.toMatchObject({ status: 503 });
    expect(db.orders[0].status).toBe('confirmed');

    failing = false;
    await expect(service.handleWebhook(event('msg_1'), {})).resolves.toMatchObject({ processed: true });
    expect(db.orders[0].status).toBe('delivered');
    expect(db.supplier_webhook_events[0].processed_at).toBeTruthy();
  });

  it('asks the supplier to retry when the event cannot be recorded', async () => {
    const { recharge, service } = makeService(
      { supplier_order_id: 'RG-1', supplier_order_ids: ['RG-1'] },
      { failOn: (table, mode) => table === 'supplier_webhook_events' && mode === 'insert' },
    );
    recharge.verifyWebhook.mockReturnValue({ valid: true });

    await expect(service.handleWebhook(event('msg_1'), {})).rejects.toMatchObject({ status: 503 });
  });

  it('applies a webhook that arrived before the supplier order id was saved', async () => {
    const { db, recharge, service } = makeService();
    recharge.verifyWebhook.mockReturnValue({ valid: true });
    recharge.createOrder.mockImplementation(async () => {
      await service.handleWebhook(event('msg_early'), {});
      return { order_id: 'RG-1', status: 'pending' };
    });

    const result = await service.submitForOrder('order-1');

    expect(db.orders[0].status).toBe('delivered');
    expect(result.order.status).toBe('delivered');
    expect(db.supplier_webhook_events[0]).toMatchObject({ order_id: 'order-1' });
    expect(db.supplier_webhook_events[0].processed_at).toBeTruthy();
  });
});

describe('SupplierOrdersService partially created supplier orders', () => {
  const partial = (status: string) => ({
    results: [
      { part: 1, order: { order_id: 'RG-1', status } },
      { part: 2, error: { code: 'out_of_stock', message: 'Out of stock' } },
    ],
    summary: { created: 1, failed: 1 },
  });

  it('does not deliver on submit when one part was never created', async () => {
    const { db, recharge, service } = makeService();
    recharge.createOrder.mockResolvedValue(partial('delivered'));

    const result = await service.submitForOrder('order-1');

    expect(result.supplierStatus).toBe('partially_delivered');
    expect(db.orders[0]).toMatchObject({
      status: 'confirmed',
      supplier_status: 'partially_delivered',
      supplier_failed_parts: 1,
      supplier_failure_reason: 'Out of stock',
    });
  });

  it('does not deliver on webhook when one part was never created', async () => {
    const { db, recharge, service } = makeService();
    recharge.createOrder.mockResolvedValue(partial('pending'));
    recharge.verifyWebhook.mockReturnValue({ valid: true });
    await service.submitForOrder('order-1');

    await service.handleWebhook(
      JSON.stringify({ type: 'order.delivered', id: 'msg_1', data: { order_id: 'RG-1' } }),
      {},
    );

    expect(db.orders[0]).toMatchObject({ status: 'confirmed', supplier_status: 'partially_delivered' });
  });

  it('does not deliver on status sync when one part was never created', async () => {
    const { db, recharge, service } = makeService({
      supplier_order_id: 'RG-1',
      supplier_order_ids: ['RG-1'],
      supplier_failed_parts: 1,
      supplier_failure_reason: 'Out of stock',
    });
    recharge.getOrder.mockResolvedValue({ order_id: 'RG-1', status: 'delivered' });

    await service.syncOrderStatus('order-1');

    expect(db.orders[0]).toMatchObject({ status: 'confirmed', supplier_status: 'partially_delivered' });
  });

  it('does not deliver on status sync when a part could not be fetched', async () => {
    const { db, recharge, service } = makeService({
      supplier_order_id: 'RG-1',
      supplier_order_ids: ['RG-1', 'RG-2'],
    });
    recharge.getOrder.mockImplementation(async (id: string) => {
      if (id === 'RG-2') throw new Error('timeout');
      return { order_id: id, status: 'delivered' };
    });

    await service.syncOrderStatus('order-1');

    expect(db.orders[0]).toMatchObject({ status: 'confirmed', supplier_status: 'pending' });
  });
});

describe('SupplierOrdersService failed orders', () => {
  const failed = {
    status: 'failed',
    supplier_order_id: 'RG-1',
    supplier_order_ids: ['RG-1'],
    supplier_status: 'failed',
    refund_status: 'pending',
  };

  it('marks a refund as owed when the supplier fails a paid order', async () => {
    const { db, recharge, service } = makeService({
      supplier_order_id: 'RG-1',
      supplier_order_ids: ['RG-1'],
    });
    recharge.getOrder.mockResolvedValue({ order_id: 'RG-1', status: 'failed' });

    await service.syncOrderStatus('order-1');

    expect(db.orders[0]).toMatchObject({ status: 'failed', refund_status: 'pending' });
  });

  it('resubmits a failed order under a new buyer_ref', async () => {
    const { db, recharge, service } = makeService(failed);
    recharge.getOrder.mockResolvedValue({ order_id: 'RG-1', status: 'failed' });
    recharge.createOrder.mockResolvedValue({ order_id: 'RG-2', status: 'pending' });

    await service.retryFailedOrder('order-1', 'admin-1');

    expect(recharge.createOrder.mock.calls[0][0].buyer_ref).toBe('SGS-1-R2');
    expect(db.orders[0]).toMatchObject({
      status: 'confirmed',
      supplier_order_id: 'RG-2',
      supplier_attempt: 2,
      refund_status: 'none',
    });
  });

  it('attributes a retry to a super admin', async () => {
    const { db, recharge, service } = makeService(failed);
    recharge.getOrder.mockResolvedValue({ order_id: 'RG-1', status: 'failed' });
    recharge.createOrder.mockResolvedValue({ order_id: 'RG-2', status: 'pending' });

    await service.retryFailedOrder('order-1', 'super-1', 'super_admin');

    expect(db.order_audit_logs).toMatchObject([
      { action: 'supplier_order_retried', actor_id: 'super-1', actor_role: 'super_admin' },
      { action: 'supplier_order_submitted', actor_id: 'super-1', actor_role: 'super_admin' },
    ]);
  });

  it('reuses the buyer_ref when no supplier order was ever recorded', async () => {
    const { recharge, service } = makeService({
      ...failed,
      supplier_order_id: null,
      supplier_order_ids: [],
      supplier_status: null,
    });
    recharge.createOrder.mockResolvedValue({ order_id: 'RG-1', status: 'pending' });

    await service.retryFailedOrder('order-1', 'admin-1');

    expect(recharge.createOrder.mock.calls[0][0].buyer_ref).toBe('SGS-1');
  });

  it.each(['delivered', 'pending'])(
    'refuses to retry while the supplier reports the old order as %s',
    async (status) => {
      const { db, recharge, service } = makeService(failed);
      recharge.getOrder.mockResolvedValue({ order_id: 'RG-1', status });

      await expect(service.retryFailedOrder('order-1', 'admin-1')).rejects.toMatchObject({ status: 409 });
      expect(recharge.createOrder).not.toHaveBeenCalled();
      expect(db.orders[0].status).toBe('failed');
    },
  );

  it('refuses to retry a refunded order', async () => {
    const { recharge, service } = makeService({ ...failed, refund_status: 'refunded' });

    await expect(service.retryFailedOrder('order-1', 'admin-1')).rejects.toMatchObject({ status: 409 });
    expect(recharge.createOrder).not.toHaveBeenCalled();
  });
});

describe('SupplierOrdersService submissions with an unknown outcome', () => {
  const timeout = new RechargeGamesApiError('timed out', 0, 'timeout');
  const refused = new RechargeGamesApiError('Out of stock', 422, 'out_of_stock');
  const event = (data: Row, type = 'order.delivered') =>
    JSON.stringify({ type, id: 'msg_1', data: { order_id: 'RG-1', ...data } });

  it('remembers that the supplier may have accepted a timed-out order', async () => {
    const { db, recharge, service } = makeService();
    recharge.createOrder.mockRejectedValue(timeout);

    await expect(service.submitForOrder('order-1')).rejects.toThrow(/timed out/);

    expect(db.orders[0].supplier_status).toBe('submitting');
  });

  it('clears the marker when the supplier clearly refused the order', async () => {
    const { db, recharge, service } = makeService();
    recharge.createOrder.mockRejectedValue(refused);

    await expect(service.submitForOrder('order-1')).rejects.toThrow(/stock/);

    expect(db.orders[0].supplier_status).toBeNull();
  });

  it('keeps the marker when a refusal follows an earlier timeout', async () => {
    const { db, recharge, service } = makeService({ supplier_status: 'submitting' });
    recharge.createOrder.mockRejectedValue(refused);

    await expect(service.submitForOrder('order-1')).rejects.toThrow(/stock/);

    expect(db.orders[0].supplier_status).toBe('submitting');
  });

  it('keeps the marker when a retry of an unknown order is refused', async () => {
    const { db, recharge, service } = makeService({ status: 'failed', supplier_status: 'submitting' });
    recharge.createOrder.mockRejectedValue(refused);

    await expect(service.retryFailedOrder('order-1', 'admin-1')).rejects.toThrow(/stock/);

    expect(db.orders[0].supplier_status).toBe('submitting');
  });

  it('delivers a timed-out order from the webhook buyer_ref', async () => {
    const { db, recharge, service } = makeService({ quantity: 1, supplier_status: 'submitting' });
    recharge.verifyWebhook.mockReturnValue({ valid: true });

    await service.handleWebhook(event({ buyer_ref: 'SGS-1' }), {});

    expect(db.orders[0]).toMatchObject({
      status: 'delivered',
      supplier_order_id: 'RG-1',
      supplier_order_ids: ['RG-1'],
      supplier_status: 'delivered',
    });
  });

  it('asks the supplier for the buyer_ref when the webhook has none', async () => {
    const { db, recharge, service } = makeService({ quantity: 1, supplier_status: 'submitting' });
    recharge.verifyWebhook.mockReturnValue({ valid: true });
    recharge.getOrder.mockResolvedValue({ order_id: 'RG-1', buyer_ref: 'SGS-1' });

    await service.handleWebhook(event({}), {});

    expect(db.orders[0].status).toBe('delivered');
  });

  it('ignores a webhook that belongs to an earlier attempt', async () => {
    const { db, recharge, service } = makeService({ quantity: 1, supplier_attempt: 2 });
    recharge.verifyWebhook.mockReturnValue({ valid: true });

    await expect(service.handleWebhook(event({ buyer_ref: 'SGS-1' }), {})).resolves.toMatchObject({ processed: false });

    expect(db.orders[0]).toMatchObject({ status: 'confirmed', supplier_order_id: null });
  });

  it('does not finish a multi-part order from one unlinked part', async () => {
    const { db, recharge, service } = makeService({ quantity: 2, supplier_status: 'submitting' });
    recharge.verifyWebhook.mockReturnValue({ valid: true });

    await service.handleWebhook(event({ buyer_ref: 'SGS-1' }), {});

    expect(db.orders[0]).toMatchObject({ status: 'confirmed', supplier_order_id: null });
  });

  it('keeps the webhook result when it lands while the submit is in flight', async () => {
    const { db, recharge, service } = makeService({ quantity: 1 });
    recharge.verifyWebhook.mockReturnValue({ valid: true });
    recharge.createOrder.mockImplementation(async () => {
      await service.handleWebhook(event({ buyer_ref: 'SGS-1' }), {});
      return { order_id: 'RG-1', status: 'pending' };
    });

    await service.submitForOrder('order-1');

    expect(db.orders[0]).toMatchObject({ status: 'delivered', supplier_status: 'delivered' });
  });
});

describe('SupplierOrdersService mixed multi-part results', () => {
  it('does not deliver on submit when one of two parts failed', async () => {
    const { db, recharge, service } = makeService();
    recharge.createOrder.mockResolvedValue({
      results: [
        { order: { order_id: 'RG-1', status: 'delivered' } },
        { order: { order_id: 'RG-2', status: 'failed' } },
      ],
    });

    await service.submitForOrder('order-1');

    expect(db.orders[0]).toMatchObject({ status: 'confirmed', supplier_status: 'partially_delivered' });
  });

  it('stays pending until every part has reported', async () => {
    const { db, recharge, service } = makeService({
      supplier_order_id: 'RG-1',
      supplier_order_ids: ['RG-1', 'RG-2'],
      supplier_status: 'pending',
    });
    recharge.verifyWebhook.mockReturnValue({ valid: true });
    const send = (id: string, type: string) =>
      service.handleWebhook(JSON.stringify({ type, id: `msg_${id}`, data: { order_id: id } }), {});

    await send('RG-1', 'order.delivered');
    expect(db.orders[0]).toMatchObject({ status: 'confirmed', supplier_status: 'pending' });

    await send('RG-2', 'order.failed');
    expect(db.orders[0]).toMatchObject({ status: 'confirmed', supplier_status: 'partially_delivered' });
  });
});

describe('SupplierOrdersService customer notifications', () => {
  it.each([['order.delivered', /delivered/i]])('notifies once on %s', async (type, text) => {
    const db = makeDb({ user_id: 'u1', supplier_order_id: 'RG-1', supplier_order_ids: ['RG-1'], supplier_status: 'pending' });
    const recharge = makeRecharge();
    recharge.verifyWebhook.mockReturnValue({ valid: true });
    const notifyUser = vi.fn(async (_userId: string, _input: any) => undefined);
    const service = new SupplierOrdersService(createFakeSupabase(db), recharge, { notifyUser } as any);

    for (const id of ['m1', 'm2']) {
      await service.handleWebhook(JSON.stringify({ type, id, data: { order_id: 'RG-1', failure_reason: 'internal supplier text' } }), {});
    }

    expect(notifyUser).toHaveBeenCalledTimes(1);
    expect(notifyUser.mock.calls[0][0]).toBe('u1');
    expect(notifyUser.mock.calls[0][1].message).toMatch(text);
    expect(notifyUser.mock.calls[0][1].message).not.toContain('internal supplier text');
  });
});

describe('SupplierOrdersService failure notifications', () => {
  it('does not tell the customer when the supplier fails', async () => {
    const db = makeDb({ user_id: 'u1', supplier_order_id: 'RG-1', supplier_order_ids: ['RG-1'], supplier_status: 'pending' });
    const recharge = makeRecharge();
    recharge.verifyWebhook.mockReturnValue({ valid: true });
    const notifyUser = vi.fn(async (_userId: string, _input: any) => undefined);
    const service = new SupplierOrdersService(createFakeSupabase(db), recharge, { notifyUser } as any);

    await service.handleWebhook(
      JSON.stringify({ type: 'order.failed', id: 'm1', data: { order_id: 'RG-1', failure_reason: 'out of stock' } }),
      {},
    );

    expect(db.orders[0].supplier_status).toBe('failed');
    expect(notifyUser).not.toHaveBeenCalled();
  });
});

describe('SupplierOrdersService double submit guard', () => {
  it('refuses a second submit while one is still waiting on the supplier', async () => {
    const { recharge, service } = makeService({
      supplier_status: 'submitting',
      supplier_updated_at: new Date(Date.now() - 10_000).toISOString(),
    });

    await expect(service.submitForOrder('order-1', 'admin-1')).rejects.toMatchObject({ status: 409 });
    expect(recharge.createOrder).not.toHaveBeenCalled();
  });

  it('lets only one of two simultaneous submits reach the supplier', async () => {
    const { recharge, service } = makeService();
    recharge.createOrder.mockImplementation(
      () => new Promise(() => {}), // the supplier never answers in this test
    );

    const first = service.submitForOrder('order-1', 'admin-1');
    const second = service.submitForOrder('order-1', 'admin-2');
    void first.catch(() => undefined);

    await expect(second).rejects.toMatchObject({ status: 409 });
    expect(recharge.createOrder).toHaveBeenCalledTimes(1);
  });
});
