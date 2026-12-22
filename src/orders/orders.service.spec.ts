import { Test, type TestingModule } from '@nestjs/testing';

import { createFakeSupabase } from '../testing/fake-supabase.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import { OrderService } from './orders.service.js';
import type { CreateOrderDto } from './dto/create-order.dto.js';

const PACKAGE_ROW = {
  id: 'pkg-1',
  game_id: 'game-1',
  name: '50',
  price: 60,
  selling_price: 100,
  is_active: true,
  games: {
    id: 'game-1',
    name: 'mlbb',
    is_active: true,
    requires_uid: true,
    requires_server_id: false,
  },
};

type Row = Record<string, unknown>;

const CUSTOMER_ORDER_ROW = {
  id: 'order-1',
  order_number: 'SGS-1',
  status: 'pending',
  product_name: 'mlbb - 50',
  player_id: '123456789',
  quantity: 1,
  amount: 100,
  currency: 'BDT',
  payment_method: null,
  payment_id: null,
  sender_number: '',
  game_id: null,
  package_id: null,
  notes: null,
  created_at: '2026-12-19T10:00:00Z',
  updated_at: null,
  completed_at: null,
};

/** Mock Supabase client capturing the inserted `orders` rows. */
function supabaseMock(): {
  supabase: SupabaseService;
  orders: Row[];
  orderQueries: Array<{ select?: string; userFilter?: unknown }>;
} {
  const orders: Row[] = [];
  const orderQueries: Array<{ select?: string; userFilter?: unknown }> = [];

  const client = {
    from(table: string) {
      if (table === 'packages') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: async () => ({ data: PACKAGE_ROW, error: null }),
        };
        return chain;
      }

      if (table === 'orders') {
        const captured: { select?: string; userFilter?: unknown } = {};
        orderQueries.push(captured);
        const listResult = {
          data: [CUSTOMER_ORDER_ROW],
          error: null,
          count: 1,
        };
        const chain: any = {
          insert: (row: Row) => {
            orders.push(row);
            return {
              select: () => ({
                single: async () => ({
                  data: { ...row, id: 'order-1' },
                  error: null,
                }),
              }),
            };
          },
          select: (columns?: string) => {
            captured.select = columns ?? '';
            return chain;
          },
          eq: (column: string, value: unknown) => {
            if (column === 'user_id') captured.userFilter = value;
            return chain;
          },
          or: () => chain,
          gte: () => chain,
          order: () => chain,
          range: () => chain,
          // Supabase builders are thenables — the mock mirrors that.
          // eslint-disable-next-line unicorn/no-thenable
          then: (onFulfilled: any, onRejected: any) =>
            Promise.resolve(listResult).then(onFulfilled, onRejected),
        };
        return chain;
      }

      if (table === 'order_audit_logs') {
        return { insert: async () => ({ error: null }) };
      }

      throw new Error(`Unexpected table: ${table}`);
    },
  };

  return {
    supabase: { client } as unknown as SupabaseService,
    orders,
    orderQueries,
  };
}

async function buildService(): Promise<{
  service: OrderService;
  orders: Row[];
  orderQueries: Array<{ select?: string; userFilter?: unknown }>;
}> {
  const { supabase, orders, orderQueries } = supabaseMock();
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      OrderService,
      { provide: SupabaseService, useValue: supabase },
    ],
  }).compile();

  return { service: module.get(OrderService), orders, orderQueries };
}

const DTO: CreateOrderDto = {
  packageId: 'pkg-1',
  playerId: '123456789',
};

describe('OrderService quantity', () => {
  it('stores totals for the requested quantity', async () => {
    const { service, orders } = await buildService();

    const result = await service.createPending(
      { ...DTO, quantity: 3 },
      'customer-1',
    );

    expect(orders).toHaveLength(1);
    expect(orders[0].quantity).toBe(3);
    // amount = selling price × qty, cost = supplier price × qty, so every
    // downstream profit/revenue report (amount − cost_price) stays correct.
    expect(orders[0].amount).toBe(300);
    expect(orders[0].cost_price).toBe(180);
    expect(String(orders[0].notes)).toContain('"quantity":3');
    expect(result.amount).toBe(300);
  });

  it('defaults to a single unit when quantity is omitted', async () => {
    const { service, orders } = await buildService();

    const result = await service.createPending(DTO, 'customer-1');

    expect(orders[0].quantity).toBe(1);
    expect(orders[0].amount).toBe(100);
    expect(orders[0].cost_price).toBe(60);
    expect(result.amount).toBe(100);
  });

  it('clamps the quantity into the supported 1-50 range', async () => {
    const { service, orders } = await buildService();

    await service.createPending({ ...DTO, quantity: 0 }, 'customer-1');
    await service.createPending({ ...DTO, quantity: 99 }, 'customer-1');

    expect(orders[0].quantity).toBe(1);
    expect(orders[1].quantity).toBe(50);
    expect(orders[1].amount).toBe(5000);
  });
});

describe('OrderService customer list', () => {
  it('scopes to the customer and never selects cost/profit columns', async () => {
    const { service, orderQueries } = await buildService();

    const result = await service.listMine('customer-1', { status: 'all' });

    const query = orderQueries[orderQueries.length - 1];
    expect(query.userFilter).toBe('customer-1');
    expect(query.select).toContain('order_number');
    expect(query.select).toContain('quantity');
    // Internal money fields must never reach the customer payload.
    expect(query.select).not.toContain('cost_price');
    expect(query.select).not.toContain('profit');
    expect(result.data).toHaveLength(1);
    expect(result.pagination).toMatchObject({ page: 1, total: 1, totalPages: 1 });
  });

  it('rejects an unknown status filter', async () => {
    const { service } = await buildService();

    await expect(
      service.listMine('customer-1', { status: 'shipped' }),
    ).rejects.toThrow('Invalid order status filter');
  });

  it('accepts every real order status', async () => {
    const { service } = await buildService();

    const result = await service.listMine('customer-1', { status: 'delivered' });

    expect(result.data).toHaveLength(1);
    expect(result.pagination.total).toBe(1);
  });
});

describe('OrderService package requirement', () => {
  it('never prices an order from client-supplied names', async () => {
    const { service, orders } = await buildService();

    await expect(
      service.createPending(
        { gameId: 'ff', gameName: 'Free Fire', packageName: '25 Diamonds', playerId: '123456789' } as any,
        'customer-1',
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(orders).toHaveLength(0);
  });
});

describe('OrderService refunds', () => {
  function build(overrides: Row = {}) {
    const db = {
      orders: [
        { id: 'order-1', status: 'failed', amount: 100, refund_status: 'pending', supplier_order_id: null, supplier_status: null, notes: null, ...overrides } as Record<string, any>,
      ],
      order_audit_logs: [] as Record<string, any>[],
    };
    return { db, service: new OrderService(createFakeSupabase(db)) };
  }

  it('marks a refund as owed when an admin fails a paid order', async () => {
    const { db, service } = build({ status: 'confirmed', refund_status: 'none' });

    await service.markFailed('order-1', 'admin-1', 'No stock');

    expect(db.orders[0]).toMatchObject({ status: 'failed', refund_status: 'pending' });
  });

  it('records a full refund once', async () => {
    const { db, service } = build();

    await service.markRefunded('order-1', 'admin-1', { reference: 'TRX9' });

    expect(db.orders[0]).toMatchObject({
      status: 'failed',
      refund_status: 'refunded',
      refund_amount: 100,
      refund_reference: 'TRX9',
      refunded_by: 'admin-1',
    });
    expect(db.order_audit_logs[0]).toMatchObject({ action: 'order_refunded', actor_id: 'admin-1' });
    await expect(service.markRefunded('order-1', 'admin-1', {})).rejects.toMatchObject({ status: 409 });
  });

  it('attributes failures and refunds to a super admin', async () => {
    const { db, service } = build({ status: 'confirmed', refund_status: 'none' });

    await service.markFailed('order-1', 'super-1', 'No stock', {}, 'super_admin');
    await service.markRefunded('order-1', 'super-1', {}, 'super_admin');

    expect(db.order_audit_logs).toMatchObject([
      { action: 'order_failed', actor_id: 'super-1', actor_role: 'super_admin' },
      { action: 'order_refunded', actor_id: 'super-1', actor_role: 'super_admin' },
    ]);
  });

  it('rejects a refund larger than the paid amount', async () => {
    const { service } = build();
    await expect(service.markRefunded('order-1', 'admin-1', { amount: 101 })).rejects.toMatchObject({ status: 400 });
  });

  it('refuses to refund an order that has not failed', async () => {
    const { service } = build({ status: 'confirmed', refund_status: 'none' });
    await expect(service.markRefunded('order-1', 'admin-1', {})).rejects.toMatchObject({ status: 409 });
  });

  it.each(['pending', 'delivered'])(
    'refuses to refund while the supplier order is %s',
    async (supplier_status) => {
      const { service } = build({ supplier_order_id: 'RG-1', supplier_status });
      await expect(service.markRefunded('order-1', 'admin-1', {})).rejects.toMatchObject({ status: 409 });
    },
  );
});

describe('OrderService manual changes during a supplier order', () => {
  function build(overrides: Row = {}) {
    const db = {
      orders: [
        { id: 'order-1', status: 'confirmed', amount: 100, refund_status: 'none', supplier_order_id: null, supplier_status: null, notes: null, ...overrides } as Record<string, any>,
      ],
      order_audit_logs: [] as Record<string, any>[],
    };
    return { order: db.orders[0], db, service: new OrderService(createFakeSupabase(db)) };
  }

  it.each(['submitting', 'pending'])('blocks deliver and fail while the supplier is %s', async (supplier_status) => {
    const { order, service } = build({ supplier_status });

    await expect(service.markDelivered('order-1', 'admin-1')).rejects.toMatchObject({ status: 409 });
    await expect(service.markFailed('order-1', 'admin-1')).rejects.toMatchObject({ status: 409 });
    expect(order.status).toBe('confirmed');
  });

  it('blocks a refund while a timed-out submission is unresolved', async () => {
    const { order, service } = build({ status: 'failed', refund_status: 'pending', supplier_status: 'submitting' });

    await expect(service.markRefunded('order-1', 'admin-1')).rejects.toMatchObject({ status: 409 });
    expect(order.refund_status).toBe('pending');
  });

  it('lets an admin who checked the supplier panel continue, and records it', async () => {
    const { db, order, service } = build({ supplier_status: 'submitting' });

    await service.markFailed('order-1', 'admin-1', 'Not received', { supplierChecked: true });
    await service.markRefunded('order-1', 'admin-1', { supplierChecked: true });

    expect(order).toMatchObject({ status: 'failed', refund_status: 'refunded' });
    expect(db.order_audit_logs.every((row) => row.metadata.supplierChecked === true)).toBe(true);
  });

  it('still allows manual delivery when no supplier order is running', async () => {
    const { order, service } = build();
    await service.markDelivered('order-1', 'admin-1');
    expect(order.status).toBe('delivered');
  });

  it.each([null, 'failed', 'partially_failed', 'partially_delivered'])(
    'never marks a supplier order delivered when the supplier status is %s',
    async (supplier_status) => {
      const { order, service } = build({ supplier_product_key: 'ff-100', supplier_id: 'sup', supplier_status });

      await expect(
        service.markDelivered('order-1', 'admin-1', { supplierChecked: true }),
      ).rejects.toMatchObject({ status: 409 });
      expect(order.status).toBe('confirmed');
    },
  );

  it('marks a supplier order delivered once the supplier delivered it', async () => {
    const { order, service } = build({ supplier_product_key: 'ff-100', supplier_id: 'sup', supplier_status: 'delivered' });
    await service.markDelivered('order-1', 'admin-1');
    expect(order.status).toBe('delivered');
  });

  it('can correct a failed order that the supplier delivered', async () => {
    const { order, service } = build({ status: 'failed', refund_status: 'pending', supplier_status: 'delivered' });

    await service.markDelivered('order-1', 'admin-1');

    expect(order).toMatchObject({ status: 'delivered', refund_status: 'none' });
  });

  it.each([
    { supplier_status: 'delivered', refund_status: 'refunded' },
    { supplier_status: 'failed', refund_status: 'pending' },
  ])('does not deliver a failed order when $supplier_status/$refund_status', async (state) => {
    const { order, service } = build({ status: 'failed', ...state });
    await expect(service.markDelivered('order-1', 'admin-1')).rejects.toMatchObject({ status: 409 });
    expect(order.status).toBe('failed');
  });
});

describe('OrderService.confirm price check', () => {
  const HOUR = 3_600_000;

  function build(options: { ageHours?: number; pkg?: Row; order?: Row } = {}) {
    const db = {
      orders: [
        {
          id: 'order-1', order_number: 'SGS-1', status: 'submitted', amount: 110, cost_price: 100, quantity: 1,
          package_id: 'pkg-1', supplier_id: 'sup', supplier_product_key: 'k', supplier_status: null,
          created_at: new Date(Date.now() - (options.ageHours ?? 1) * HOUR).toISOString(),
          ...options.order,
        } as Record<string, any>,
      ],
      packages: [
        { id: 'pkg-1', price: 100, selling_price: 110, is_active: true, is_published: true, supplier_available: true, ...options.pkg },
      ],
      order_audit_logs: [] as Record<string, any>[],
    };
    const submitForOrder = vi.fn(async () => ({ submitted: true }));
    const service = new OrderService(createFakeSupabase(db), { submitForOrder } as any);
    return { db, order: db.orders[0], service, submitForOrder };
  }

  it.each([
    ['cost now exceeds what was paid', { pkg: { price: 200, selling_price: 220 } }],
    ['package was switched off', { pkg: { is_active: false } }],
    ['supplier dropped the package', { pkg: { supplier_available: false } }],
    ['day-old order is below the current price', { ageHours: 25, pkg: { selling_price: 120 } }],
  ])('confirms payment but holds the top-up when %s', async (_name, options) => {
    const { db, order, service, submitForOrder } = build(options);

    const result = await service.confirm('order-1', 'admin-1');

    expect(submitForOrder).not.toHaveBeenCalled();
    expect(order.status).toBe('confirmed');
    expect(result.supplier_result).toMatchObject({ submitted: false, held: true });
    expect(order.supplier_failure_reason).toMatch(/^Held:/);
    expect(db.order_audit_logs.some((row) => row.action === 'supplier_order_held')).toBe(true);
  });

  it.each([
    ['nothing changed', {}],
    ['an old order still matches the price', { ageHours: 500 }],
    ['a recent order is below a new price that still covers cost', { pkg: { selling_price: 120 } }],
    ['the package was already sold below cost on purpose', { order: { cost_price: 150 }, pkg: { price: 150 } }],
  ])('submits automatically when %s', async (_name, options) => {
    const { service, submitForOrder } = build(options);
    await service.confirm('order-1', 'admin-1');
    expect(submitForOrder).toHaveBeenCalledTimes(1);
  });

  it('attributes confirmation, top-up and holds to a super admin', async () => {
    const ok = build();
    await ok.service.confirm('order-1', 'super-1', 'super_admin');
    expect(ok.submitForOrder).toHaveBeenCalledWith('order-1', 'super-1', 'super_admin');
    expect(ok.db.order_audit_logs).toMatchObject([
      { action: 'payment_confirmed', actor_id: 'super-1', actor_role: 'super_admin' },
    ]);

    const held = build({ pkg: { is_active: false } });
    await held.service.confirm('order-1', 'super-1', 'super_admin');
    expect(held.db.order_audit_logs).toMatchObject([
      { action: 'payment_confirmed', actor_id: 'super-1', actor_role: 'super_admin' },
      { action: 'supplier_order_held', actor_id: 'super-1', actor_role: 'super_admin' },
    ]);
  });
});

describe('OrderService player check on order creation', () => {
  const build = (checkPlayer: () => Promise<unknown>) => {
    const { supabase, orders } = supabaseMock();
    return { orders, service: new OrderService(supabase, undefined, { checkPlayer } as any) };
  };

  it('stores the server-checked username, never the one sent by the client', async () => {
    const { orders, service } = build(async () => ({ status: 'found', username: 'RealName', region: null }));
    const result = await service.createPending({ ...DTO, verifiedUsername: 'Fake' }, 'customer-1');
    expect(JSON.parse(String(orders[0].notes)).verifiedUsername).toBe('RealName');
    expect(result.username).toBe('RealName');
  });

  it('stores no username when it could not be checked', async () => {
    const { orders, service } = build(async () => ({ status: 'unavailable', username: null, region: null }));
    await service.createPending({ ...DTO, verifiedUsername: 'Fake' }, 'customer-1');
    expect(JSON.parse(String(orders[0].notes)).verifiedUsername).toBeNull();
  });

  it('creates no order for a player that does not exist', async () => {
    const { orders, service } = build(async () => { throw new Error('Player not found'); });
    await expect(service.createPending(DTO, 'customer-1')).rejects.toThrow('Player not found');
    expect(orders).toHaveLength(0);
  });
});

describe('OrderService customer notifications', () => {
  function build(status: string, extra: Row = {}) {
    const db = {
      orders: [{ id: 'order-1', order_number: 'SGS-1', user_id: 'u1', status, amount: 100, refund_status: 'none', supplier_status: null, notes: null, ...extra } as Record<string, any>],
      order_audit_logs: [] as Record<string, any>[],
    };
    const notifyUser = vi.fn(async (_userId: string, _input: any) => undefined);
    return { notifyUser, service: new OrderService(createFakeSupabase(db), undefined, undefined, { notifyUser } as any) };
  }

  it.each([
    ['confirm', 'submitted', {}, /confirmed/i],
    ['reject', 'submitted', {}, /rejected/i],
    ['markDelivered', 'confirmed', {}, /delivered/i],
    ['markRefunded', 'failed', { refund_status: 'pending' }, /refund/i],
  ] as const)('tells the customer after %s', async (method, status, extra, text) => {
    const { notifyUser, service } = build(status, extra);
    await (service[method] as any)('order-1', 'admin-1');
    expect(notifyUser).toHaveBeenCalledTimes(1);
    const [userId, input] = notifyUser.mock.calls[0];
    expect(userId).toBe('u1');
    expect(input.orderId).toBe('order-1');
    expect(`${input.title} ${input.message}`).toMatch(text);
  });
});

describe('OrderService failure notifications', () => {
  it('does not tell the customer when an order is marked failed', async () => {
    const db = {
      orders: [{ id: 'order-1', order_number: 'SGS-1', user_id: 'u1', status: 'confirmed', amount: 100, refund_status: 'none', supplier_status: null, notes: null } as Record<string, any>],
      order_audit_logs: [] as Record<string, any>[],
    };
    const notifyUser = vi.fn(async (_userId: string, _input: any) => undefined);
    const service = new OrderService(createFakeSupabase(db), undefined, undefined, { notifyUser } as any);

    await service.markFailed('order-1', 'admin-1');

    expect(db.orders[0].status).toBe('failed');
    expect(notifyUser).not.toHaveBeenCalled();
  });
});

describe('OrderService per-customer order limits', () => {
  function build(rows: Record<string, any>[]) {
    const db = { orders: rows, packages: [], order_audit_logs: [] as Record<string, any>[] };
    return new OrderService(createFakeSupabase(db));
  }
  const dto = { packageId: '11111111-1111-4111-8111-111111111111', playerId: '123' } as CreateOrderDto;

  it('refuses a sixth unpaid order', async () => {
    const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const service = build(
      Array.from({ length: 5 }, (_, i) => ({ id: `o${i}`, user_id: 'u1', status: 'pending', created_at: old })),
    );
    await expect(service.createPending(dto, 'u1')).rejects.toMatchObject({ status: 429 });
  });

  it('refuses more than 15 orders in 10 minutes', async () => {
    const now = new Date().toISOString();
    const service = build(
      Array.from({ length: 15 }, (_, i) => ({ id: `o${i}`, user_id: 'u1', status: 'rejected', created_at: now })),
    );
    await expect(service.createPending(dto, 'u1')).rejects.toMatchObject({ status: 429 });
  });

  it('does not count other customers', async () => {
    const now = new Date().toISOString();
    const service = build(
      Array.from({ length: 15 }, (_, i) => ({ id: `o${i}`, user_id: 'u2', status: 'pending', created_at: now })),
    );
    // Gets past the limits and fails later on the missing package instead.
    await expect(service.createPending(dto, 'u1')).rejects.toMatchObject({ status: 400 });
  });
});
