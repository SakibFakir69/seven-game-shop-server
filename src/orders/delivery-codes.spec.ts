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
    expect(
      orderNotification('delivered', { id: 'o', order_number: 'SGS-1', player_id: null, notes: JSON.stringify({ delivery: 'account' }) }).title,
    ).toBe('Subscription activated');
  });
});
