import { deliveryOf } from '../orders/order-delivery.js';

export type OrderEvent =
  | 'confirmed'
  | 'rejected'
  | 'delivered'
  | 'refunded';
// There is deliberately no 'failed' event: failures are not sent to customers.

/** Customer-facing text. Never include supplier errors or admin details. */
export function orderNotification(
  event: OrderEvent,
  order: { id: string; order_number?: string | null; player_id?: string | null; notes?: unknown },
  detail?: string | null,
) {
  const name = `Order ${order.order_number ?? ''}`.trim();
  // Gift cards: the code waits on the order. Subscriptions: on the account.
  const kind = 'player_id' in order ? deliveryOf(order) : 'player';
  const texts: Record<OrderEvent, [string, string]> = {
    confirmed: [
      'Payment confirmed',
      kind === 'code'
        ? `${name}: your payment is confirmed. Your code will be ready soon.`
        : kind === 'account'
          ? `${name}: your payment is confirmed and your subscription is being activated.`
          : `${name}: your payment is confirmed and your top-up is being processed.`,
    ],
    rejected: [
      'Payment rejected',
      `${name}: ${detail || 'your payment could not be verified'}. Contact support if you think this is a mistake.`,
    ],
    delivered:
      kind === 'code'
        ? ['Your code is ready', `${name}: open My Orders to see and copy your code.`]
        : kind === 'account'
          ? ['Subscription activated', `${name}: your plan is active on your account. You can change your password now.`]
          : ['Top-up delivered', `${name} has been delivered.`],
    refunded: [
      'Refund sent',
      `${name}: ${detail || 'your refund'} has been sent back to you.`,
    ],
  };
  const [title, message] = texts[event];
  return {
    title,
    message,
    type:
      event === 'rejected'
        ? ('alert' as const)
        : ('info' as const),
    orderId: order.id,
    // Tapping the notification opens this order on My Orders.
    actionUrl: `/dashboard/orders?order=${encodeURIComponent(order.id)}`,
  };
}
