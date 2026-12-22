/**
 * Gift card codes for the customer who owns the order: only once it is
 * delivered, and only for code-delivered packs (no player ID). One per line.
 */
export function deliveryCodes(
  order: {
    status?: string | null;
    player_id?: string | null;
    refund_status?: string | null;
    notes?: unknown;
  },
  note: unknown,
): string[] | null {
  if (order.status !== 'delivered' || order.player_id || order.refund_status === 'refunded') return null;
  // Subscriptions are activated on the customer's account: no code to show.
  if (deliveryOf(order) !== 'code') return null;
  if (typeof note !== 'string') return null;
  const codes = note
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return codes.length ? codes : null;
}

/** How an order reaches the customer, from its notes (older orders: by player ID). */
export function deliveryOf(order: { player_id?: string | null; notes?: unknown }): 'player' | 'code' | 'account' {
  let notes: any = order.notes;
  if (typeof notes === 'string') {
    try {
      notes = JSON.parse(notes);
    } catch {
      notes = null;
    }
  }
  const kind = notes && typeof notes === 'object' ? notes.delivery : undefined;
  if (kind === 'player' || kind === 'code' || kind === 'account') return kind;
  return order.player_id ? 'player' : 'code';
}

/**
 * What the customer sees about how their order reaches them: the kind, the
 * masked account for a subscription, and gift card codes once delivered.
 */
export function customerDelivery(
  order: { status?: string | null; player_id?: string | null; refund_status?: string | null; notes?: unknown },
  note: unknown,
) {
  const delivery = deliveryOf(order);
  let notes: any = null;
  try {
    notes = typeof order.notes === 'string' ? JSON.parse(order.notes) : order.notes;
  } catch {
    notes = null;
  }
  const accountEmail =
    delivery === 'account' && typeof notes?.accountEmail === 'string' ? notes.accountEmail : null;
  // The in-game name found when the player ID was checked at checkout.
  const playerName =
    delivery === 'player' && typeof notes?.verifiedUsername === 'string' && notes.verifiedUsername.trim()
      ? notes.verifiedUsername.trim()
      : null;
  return {
    delivery,
    account_email: accountEmail,
    player_name: playerName,
    delivery_codes: deliveryCodes(order, note),
  };
}
