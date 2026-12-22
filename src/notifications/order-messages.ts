export type OrderEvent =
  | 'confirmed'
  | 'rejected'
  | 'delivered'
  | 'refunded';
// There is deliberately no 'failed' event: failures are not sent to customers.

/** Customer-facing text. Never include supplier errors or admin details. */
export function orderNotification(
  event: OrderEvent,
  order: { id: string; order_number?: string | null; player_id?: string | null },
  detail?: string | null,
) {
  const name = `Order ${order.order_number ?? ''}`.trim();
  // An order with no player ID is a gift card: its code waits on the order.
  const isCode = 'player_id' in order && !order.player_id;
  const texts: Record<OrderEvent, [string, string]> = {
    confirmed: [
      'Payment confirmed',
      `${name}: your payment is confirmed and your top-up is being processed.`,
    ],
    rejected: [
      'Payment rejected',
      `${name}: ${detail || 'your payment could not be verified'}. Contact support if you think this is a mistake.`,
    ],
    delivered: isCode
      ? ['Your code is ready', `${name}: open My Orders to see and copy your code.`]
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
  };
}
