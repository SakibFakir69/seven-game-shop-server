import { describe, expect, it, vi } from 'vitest';

import { SupabaseService } from '../supabase/supabase.service.js';
import { RechargeGamesClient } from './rechargegames.client.js';
import { SupplierOrdersService } from './supplier-orders.service.js';

type Row = Record<string, any>;

interface FakeDb {
  suppliers: Row[];
  orders: Row[];
  packages: Row[];
  order_audit_logs: Row[];
  supplier_webhook_events: Row[];
}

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

function createSupabase(db: FakeDb): SupabaseService {
  function from(table: keyof FakeDb) {
    let mode: 'select' | 'insert' | 'update' = 'select';
    let payload: Row | Row[] | null = null;
    const filters: Array<{ column: string; value: any; op: 'eq' | 'in' | 'contains' }> = [];
    let limitCount: number | null = null;

    const tableRows = (): Row[] => db[table];

    const matches = (row: Row) =>
      filters.every((filter) => {
        const value = row[filter.column];
        if (filter.op === 'eq') return value === filter.value;
        if (filter.op === 'in') return Array.isArray(filter.value) && filter.value.includes(value);
        if (filter.op === 'contains') {
          if (!Array.isArray(value)) return false;
          return (filter.value as unknown[]).every((item) => value.includes(item));
        }
        return false;
      });

    const execute = (): { data: any; error: any } => {
      if (mode === 'insert') {
        const items = Array.isArray(payload) ? payload : [payload ?? {}];
        if (table === 'supplier_webhook_events') {
          for (const item of items) {
            if (db.supplier_webhook_events.some((row) => row.id === item.id)) {
              return {
                data: null,
                error: { code: '23505', message: 'duplicate key value violates unique constraint' },
              };
            }
          }
        }
        const inserted = items.map((item) => ({ ...item }));
        tableRows().push(...inserted);
        return { data: inserted, error: null };
      }
      if (mode === 'update') {
        const updated: Row[] = [];
        for (const row of tableRows()) {
          if (!matches(row)) continue;
          Object.assign(row, payload as Row);
          updated.push(row);
        }
        return { data: updated, error: null };
      }
      let result = tableRows().filter(matches).map((row) => ({ ...row }));
      if (limitCount !== null) result = result.slice(0, limitCount);
      return { data: result, error: null };
    };

    const chain: any = {
      select: () => chain,
      insert: (rows: Row | Row[]) => {
        mode = 'insert';
        payload = rows;
        return chain;
      },
      update: (patch: Row) => {
        mode = 'update';
        payload = patch;
        return chain;
      },
      eq: (column: string, value: any) => {
        filters.push({ column, value, op: 'eq' });
        return chain;
      },
      in: (column: string, value: any[]) => {
        filters.push({ column, value, op: 'in' });
        return chain;
      },
      contains: (column: string, value: any[]) => {
        filters.push({ column, value, op: 'contains' });
        return chain;
      },
      filter: (column: string, operator: string, value: any) => {
        if (operator === 'cs') {
          const parsed = typeof value === 'string' ? JSON.parse(value) : value;
          filters.push({
            column,
            value: Array.isArray(parsed) ? parsed : [parsed],
            op: 'contains',
          });
        }
        return chain;
      },
      limit: (count: number) => {
        limitCount = count;
        return chain;
      },
      maybeSingle: async () => {
        const result = execute();
        if (result.error) return result;
        return { data: Array.isArray(result.data) ? result.data[0] ?? null : result.data, error: null };
      },
      single: async () => {
        const result = execute();
        if (result.error) return result;
        const row = Array.isArray(result.data) ? result.data[0] ?? null : result.data;
        return row ? { data: row, error: null } : { data: null, error: { message: 'No rows found' } };
      },
      // oxlint-disable-next-line unicorn/no-thenable -- emulate Supabase's thenable query builder
      then: (onFulfilled: any, onRejected: any) => Promise.resolve(execute()).then(onFulfilled, onRejected),
    };
    return chain;
  }

  return { client: { from } } as unknown as SupabaseService;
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

function makeService(orderOverrides: Row = {}) {
  const db = makeDb(orderOverrides);
  const recharge = makeRecharge();
  const service = new SupplierOrdersService(createSupabase(db), recharge);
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
