export type OrderEvent =
  | 'confirmed'
  | 'rejected'
  | 'delivered'
  | 'failed'
  | 'refunded';

/** Customer-facing text. Never include supplier errors or admin details. */
export function orderNotification(
  event: OrderEvent,
  order: { id: string; order_number?: string | null },
  detail?: string | null,
) {
  const name = `Order ${order.order_number ?? ''}`.trim();
  const texts: Record<OrderEvent, [string, string]> = {
    confirmed: [
      'Payment confirmed',
      `${name}: your payment is confirmed and your top-up is being processed.`,
    ],
    rejected: [
      'Payment rejected',
      `${name}: ${detail || 'your payment could not be verified'}. Contact support if you think this is a mistake.`,
    ],
    delivered: ['Top-up delivered', `${name} has been delivered.`],
    failed: [
      'Top-up failed',
      `${name} could not be completed. A refund is being arranged.`,
    ],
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
      event === 'failed' || event === 'rejected'
        ? ('alert' as const)
        : ('info' as const),
    orderId: order.id,
  };
}
