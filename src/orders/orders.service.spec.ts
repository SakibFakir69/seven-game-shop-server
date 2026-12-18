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

/** Mock Supabase client capturing the inserted `orders` rows. */
function supabaseMock(): { supabase: SupabaseService; orders: Row[] } {
  const orders: Row[] = [];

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
        return {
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
        };
      }

      if (table === 'order_audit_logs') {
        return { insert: async () => ({ error: null }) };
      }

      throw new Error(`Unexpected table: ${table}`);
    },
  };

  return { supabase: { client } as unknown as SupabaseService, orders };
}

async function buildService(): Promise<{
  service: OrderService;
  orders: Row[];
}> {
  const { supabase, orders } = supabaseMock();
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      OrderService,
      { provide: SupabaseService, useValue: supabase },
    ],
  }).compile();

  return { service: module.get(OrderService), orders };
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
