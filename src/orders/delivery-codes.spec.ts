import { describe, expect, it } from 'vitest';

import { deliveryCodes } from './order-delivery.js';

describe('deliveryCodes', () => {
  it('gives the codes of a delivered gift card, one per line', () => {
    expect(deliveryCodes({ status: 'delivered', player_id: null }, 'AAAA-1111\r\n\n BBBB-2222 ')).toEqual([
      'AAAA-1111',
      'BBBB-2222',
    ]);
  });

  it('gives nothing before delivery, for top-ups, or after a refund', () => {
    expect(deliveryCodes({ status: 'confirmed', player_id: null }, 'AAAA')).toBeNull();
    expect(deliveryCodes({ status: 'delivered', player_id: '12345' }, 'Topped up')).toBeNull();
    expect(deliveryCodes({ status: 'delivered', player_id: null, refund_status: 'refunded' }, 'AAAA')).toBeNull();
    expect(deliveryCodes({ status: 'delivered', player_id: null }, null)).toBeNull();
  });
});

describe('delivered notification', () => {
  it('points a gift card buyer to their code, and keeps top-up wording', async () => {
    const { orderNotification } = await import('../notifications/order-messages.js');
    expect(orderNotification('delivered', { id: 'o', order_number: 'SGS-1', player_id: null })).toMatchObject({
      title: 'Your code is ready',
    });
    expect(orderNotification('delivered', { id: 'o', order_number: 'SGS-1', player_id: '123' })).toMatchObject({
      title: 'Top-up delivered',
    });
    expect(orderNotification('delivered', { id: 'o', order_number: 'SGS-1' }).title).toBe('Top-up delivered');
    expect(orderNotification('confirmed', { id: 'o-1', order_number: 'SGS-1' }).actionUrl).toBe(
      '/dashboard/orders?order=o-1',
    );
    expect(
      orderNotification('delivered', { id: 'o', order_number: 'SGS-1', player_id: null, notes: JSON.stringify({ delivery: 'account' }) }).title,
    ).toBe('Subscription activated');
  });
});

describe('gift card codes kept and sent by hand', () => {
  it('keeps the codes of every part of an order, without repeats', async () => {
    const { mergeDeliveryNotes } = await import('../pricing/supplier-orders.service.js');
    expect(mergeDeliveryNotes('AAAA', 'BBBB\nAAAA')).toBe('AAAA\nBBBB');
    expect(mergeDeliveryNotes(null, '  ')).toBeNull();
  });

  it('needs the code when an admin delivers a gift card by hand', async () => {
    const { createFakeSupabase } = await import('../testing/fake-supabase.js');
    const { OrderService } = await import('./orders.service.js');
    const data: any = {
      orders: [
        { id: 'o1', status: 'confirmed', user_id: 'u1', player_id: null, refund_status: 'none', notes: JSON.stringify({ delivery: 'code' }) },
      ],
      order_audit_logs: [],
      notifications: [],
    };
    const service = new OrderService(createFakeSupabase(data) as any);
    await expect(service.markDelivered('o1', 'admin')).rejects.toThrow(/gift card code/);
    await service.markDelivered('o1', 'admin', { codes: 'GIFT-123' });
    expect(data.orders[0]).toMatchObject({ status: 'delivered', supplier_delivery_note: 'GIFT-123' });
  });
});

describe('player name on customer orders', () => {
  it('shows the checked in-game name for top-ups only', async () => {
    const { customerDelivery } = await import('./order-delivery.js');
    const notes = JSON.stringify({ delivery: 'player', verifiedUsername: ' NoobMaster ' });
    expect(customerDelivery({ status: 'pending', player_id: '123', notes }, null).player_name).toBe('NoobMaster');
    expect(customerDelivery({ status: 'pending', player_id: null, notes: JSON.stringify({ delivery: 'code' }) }, null).player_name).toBeNull();
  });
});
