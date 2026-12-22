import { describe, expect, it, vi } from 'vitest';

import { decryptAccountLogin, encryptAccountLogin, maskEmail } from '../common/account-login.js';
import { stripSecrets } from '../common/strip-secrets.interceptor.js';
import { createFakeSupabase, type Row } from '../testing/fake-supabase.js';
import { SupplierOrdersService } from '../pricing/supplier-orders.service.js';
import type { RechargeGamesClient } from '../pricing/rechargegames.client.js';
import { OrderService } from './orders.service.js';

process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key-for-encryption';

function db(): Record<string, Row[]> {
  return {
    users: [{ id: 'u1', status: 'active' }],
    games: [
      { id: 'cr', name: 'Crunchyroll', slug: 'crunchyroll', supplier_game_slug: 'crunchyroll', is_active: true, is_published: true, requires_uid: false, requires_server_id: false, requires_account: true, extra_regions: [], disabled_regions: [] },
    ],
    packages: [
      {
        id: 'p1', game_id: 'cr', name: '1 Month', region: null, price: 300, selling_price: 400, is_active: true,
        is_published: true, supplier_available: true, supplier_id: 'sup', supplier_product_key: 'topup/crunchyroll/fan/1 Month',
      },
    ],
    orders: [],
    order_audit_logs: [],
    supplier_webhook_events: [],
    notifications: [],
    suppliers: [{ id: 'sup', slug: 'rechargegames' }],
  };
}

function withGame(data: Record<string, Row[]>) {
  // The order lookup reads the package with its game embedded.
  data.packages[0].games = data.games[0];
  return data;
}

describe('account login encryption', () => {
  it('round-trips, never stores the password in plain text, and masks the email', () => {
    const enc = encryptAccountLogin({ email: 'jane@example.com', password: 's3cret!' });
    expect(enc).not.toContain('s3cret');
    expect(enc).not.toContain('jane');
    expect(decryptAccountLogin(enc)).toEqual({ email: 'jane@example.com', password: 's3cret!' });
    expect(decryptAccountLogin('v1.bad.bad.bad')).toBeNull();
    expect(maskEmail('jane@example.com')).toBe('ja***@example.com');
  });

  it('strips the stored login from any response', () => {
    expect(stripSecrets({ data: [{ id: 1, account_login_enc: 'x', nested: { account_login_enc: 'y', ok: 2 } }] })).toEqual({
      data: [{ id: 1, nested: { ok: 2 } }],
    });
  });
});

describe('subscription orders', () => {
  it('needs the account login, stores it encrypted and shows only a masked email', async () => {
    const data = withGame(db());
    const service = new OrderService(createFakeSupabase(data) as any);

    await expect(
      service.createPending({ packageId: 'p1' } as any, 'u1'),
    ).rejects.toThrow(/email and password of the account/);
    await expect(
      service.createPending({ packageId: 'p1', accountEmail: 'jane@example.com', accountPassword: 'pw', quantity: 2 } as any, 'u1'),
    ).rejects.toThrow(/one at a time/);

    await service.createPending(
      { packageId: 'p1', accountEmail: 'jane@example.com', accountPassword: 's3cret!' } as any,
      'u1',
    );
    const order = data.orders[0];
    expect(order.player_id).toBeNull();
    expect(String(order.account_login_enc)).not.toContain('s3cret');
    expect(decryptAccountLogin(order.account_login_enc as string)).toEqual({ email: 'jane@example.com', password: 's3cret!' });
    expect(JSON.parse(order.notes as string)).toMatchObject({ delivery: 'account', accountEmail: 'ja***@example.com' });
    expect(JSON.stringify(order.notes)).not.toContain('s3cret');
  });

  it('sends the login to the supplier and erases it once delivered', async () => {
    const data = withGame(db());
    data.orders.push({
      id: 'o1', order_number: 'SGS-9', status: 'confirmed', user_id: 'u1', game_id: 'cr', package_id: 'p1',
      player_id: null, quantity: 1, supplier_id: 'sup', supplier_product_key: 'topup/crunchyroll/fan/1 Month',
      notes: JSON.stringify({ delivery: 'account' }), pricing_snapshot: null, supplier_order_ids: [], supplier_attempt: 1,
      refund_status: 'none', account_login_enc: encryptAccountLogin({ email: 'jane@example.com', password: 's3cret!' }),
    });
    const createOrder = vi.fn().mockResolvedValue({ order_id: 'RG-1', status: 'delivered', delivery_note: 'Activated' });
    const recharge = { isConfigured: () => true, createOrder } as unknown as RechargeGamesClient;
    const supplier = new SupplierOrdersService(createFakeSupabase(data) as any, recharge);

    await supplier.submitForOrder('o1');

    expect(createOrder.mock.calls[0][0]).toMatchObject({ account_email: 'jane@example.com', account_password: 's3cret!' });
    expect(createOrder.mock.calls[0][0].player_id).toBeUndefined();
    expect(data.orders[0]).toMatchObject({ status: 'delivered', account_login_enc: null });
  });

  it('refuses to send a subscription whose login is gone', async () => {
    const data = withGame(db());
    data.orders.push({
      id: 'o2', order_number: 'SGS-10', status: 'confirmed', game_id: 'cr', player_id: null, quantity: 1,
      supplier_id: 'sup', supplier_product_key: 'k', notes: JSON.stringify({ delivery: 'account' }), account_login_enc: null,
      supplier_order_ids: [], refund_status: 'none',
    });
    const createOrder = vi.fn();
    const supplier = new SupplierOrdersService(
      createFakeSupabase(data) as any,
      { isConfigured: () => true, createOrder } as unknown as RechargeGamesClient,
    );
    await expect(supplier.submitForOrder('o2')).rejects.toThrow(/account login for this subscription is missing/);
    expect(createOrder).not.toHaveBeenCalled();
  });

  it('sells a subscription only through RechargeGames', async () => {
    const data = withGame(db());
    data.games[0].supplier_game_slug = null;
    const service = new OrderService(createFakeSupabase(data) as any);
    await expect(
      service.createPending({ packageId: 'p1', accountEmail: 'jane@example.com', accountPassword: 'pw' } as any, 'u1'),
    ).rejects.toThrow(/not available/);
  });

  it('never asks a subscription for a player ID, even if the game is marked for one', async () => {
    const data = withGame(db());
    Object.assign(data.games[0], { requires_uid: true, requires_server_id: true });
    const service = new OrderService(createFakeSupabase(data) as any);
    await service.createPending(
      { packageId: 'p1', accountEmail: 'jane@example.com', accountPassword: 'pw' } as any,
      'u1',
    );
    expect(JSON.parse(data.orders[0].notes as string)).toMatchObject({ delivery: 'account' });
  });
});

describe('unpaid orders', () => {
  it('closes orders unpaid after a day and erases their login', async () => {
    const data = db();
    const old = new Date(Date.now() - 25 * 3600_000).toISOString();
    const fresh = new Date(Date.now() - 3600_000).toISOString();
    data.orders.push(
      { id: 'old', status: 'pending', user_id: 'u1', created_at: old, notes: null, account_login_enc: 'v1.x.y.z' },
      { id: 'new', status: 'pending', user_id: 'u1', created_at: fresh, notes: null, account_login_enc: 'v1.x.y.z' },
      { id: 'paid', status: 'submitted', user_id: 'u1', created_at: old, notes: null },
    );
    const service = new OrderService(createFakeSupabase(data) as any);

    expect(await service.expireUnpaid()).toEqual({ expired: 1 });
    expect(data.orders.find((o) => o.id === 'old')).toMatchObject({ status: 'rejected', account_login_enc: null });
    expect(JSON.parse(data.orders.find((o) => o.id === 'old')!.notes as string)).toMatchObject({ rejectionReason: 'Not paid in time' });
    expect(data.orders.find((o) => o.id === 'new')?.status).toBe('pending');
    expect(data.orders.find((o) => o.id === 'paid')?.status).toBe('submitted');
  });
});

describe('customer order notes', () => {
  it('keeps admin ids and failure reasons out of what the customer sees', async () => {
    const { customerNotes } = await import('./orders.service.js');
    const raw = JSON.stringify({
      delivery: 'player',
      verifiedUsername: 'Ace',
      rejectionReason: 'Payment could not be verified',
      rejectedBy: 'admin-uuid',
      failureReason: 'supplier out of stock',
      failedBy: 'admin-uuid',
    });
    const safe = JSON.parse(customerNotes(raw)!);
    expect(safe).toEqual({
      delivery: 'player',
      verifiedUsername: 'Ace',
      rejectionReason: 'Payment could not be verified',
    });
    expect(customerNotes('not json')).toBeNull();
    expect(customerNotes(JSON.stringify({ failedBy: 'x' }))).toBeNull();
  });
});
