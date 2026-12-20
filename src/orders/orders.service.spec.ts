import { Test, type TestingModule } from '@nestjs/testing';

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
