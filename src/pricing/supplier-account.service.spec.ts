import { createFakeSupabase, type Row } from '../testing/fake-supabase.js';
import { RechargeGamesApiError } from './rechargegames.client.js';
import { SupplierAccountService } from './supplier-account.service.js';

const recent = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

function build(options: { shop?: Row[]; supplier?: Row[]; balance?: any } = {}) {
  const supplier = options.supplier ?? [];
  const recharge = {
    getBalance: vi.fn(async () => {
      if (options.balance instanceof Error) throw options.balance;
      return options.balance ?? { balance_usdt: '100.00', ledger: [] };
    }),
    listOrders: vi.fn(async (query: Record<string, any>) => {
      if (query.ids) return supplier.filter((o) => query.ids.includes(o.order_id));
      if (query.buyerRefs) return supplier.filter((o) => query.buyerRefs.includes(o.buyer_ref));
      return supplier.filter((o) => !o.old && (!query.status || o.status === query.status));
    }),
  };
  const orders = (options.shop ?? []).map((order, index) => ({
    id: `o${index + 1}`, order_number: `SG-${index + 1}`, status: 'confirmed', quantity: 1, supplier_attempt: 1,
    supplier_order_id: null, supplier_order_ids: null, supplier_status: 'pending', supplier_failed_parts: 0,
    supplier_submitted_at: recent(), created_at: recent(), ...order,
  }));
  const service = new SupplierAccountService(createFakeSupabase({ orders }), recharge as any);
  return { recharge, service };
}
const linked = (id: string, extra: Row = {}) => ({ supplier_order_id: id, supplier_order_ids: [id], ...extra });
const kinds = async (service: SupplierAccountService) => (await service.compare()).issues.map((issue) => issue.kind);

afterEach(() => vi.unstubAllEnvs());

describe('SupplierAccountService wallet', () => {
  it('shows the balance and links each charge to the shop order', async () => {
    const { service } = build({
      shop: [linked('RG-1')],
      balance: {
        balance_usdt: '97.50',
        ledger: [{ at: 1789674209.1, kind: 'order_debit', amount: '-2.50', balance_after: '97.50', ref: 'RG-1', note: 'Pack' }],
      },
    });
    const wallet = await service.wallet();
    expect(wallet).toMatchObject({ balance_usdt: 97.5, low: false });
    expect(wallet.history[0]).toMatchObject({
      at: '2026-09-17T19:43:29.100Z', amount_usdt: -2.5, supplier_order_id: 'RG-1',
      shop_order: { id: 'o1', order_number: 'SG-1' },
    });
  });

  it.each([['20.01', false], ['20', true], ['0', true]])('balance %s is low: %s', async (balance_usdt, low) => {
    vi.stubEnv('RECHARGEGAME_LOW_BALANCE_USDT', '20');
    expect(await build({ balance: { balance_usdt } }).service.wallet()).toMatchObject({ low, low_limit_usdt: 20 });
  });

  it('asks the supplier at most once a minute', async () => {
    const { recharge, service } = build();
    await service.wallet();
    await service.wallet();
    expect(recharge.getBalance).toHaveBeenCalledTimes(1);
  });

  it('reports an outage instead of showing a zero balance', async () => {
    const down = new RechargeGamesApiError('timed out', 0, 'timeout');
    await expect(build({ balance: down }).service.wallet()).rejects.toMatchObject({ status: 502 });
    await expect(build({ balance: {} }).service.wallet()).rejects.toMatchObject({ status: 502 });
  });
});

describe('SupplierAccountService orders', () => {
  it('lists supplier orders with their shop order and hides delivery codes', async () => {
    const { service } = build({
      shop: [linked('RG-1')],
      supplier: [
        { order_id: 'RG-1', buyer_ref: 'SG-1', status: 'delivered', delivery_note: 'CODE-123' },
        { order_id: 'RG-9', buyer_ref: 'other', status: 'pending' },
      ],
    });
    const { data } = await service.listOrders({});
    expect(data.map((order) => order.shop_order?.id ?? null)).toEqual(['o1', null]);
    expect(JSON.stringify(data)).not.toContain('CODE-123');
  });
});

describe('SupplierAccountService compare', () => {
  it('reports nothing when both sides agree', async () => {
    const { service } = build({
      shop: [linked('A', { status: 'delivered' }), linked('B', { status: 'failed' }), linked('C')],
      supplier: [
        { order_id: 'A', buyer_ref: 'SG-1', status: 'delivered' },
        { order_id: 'B', buyer_ref: 'SG-2', status: 'failed' },
        { order_id: 'C', buyer_ref: 'SG-3', status: 'pending' },
      ],
    });
    expect(await service.compare()).toMatchObject({ checked: 3, issues: [] });
  });

  it.each([
    ['confirmed', 'delivered', 'supplier_delivered'],
    ['failed', 'delivered', 'supplier_delivered'],
    ['delivered', 'failed', 'supplier_failed'],
    ['failed', 'pending', 'supplier_pending'],
  ])('shop %s but supplier %s is %s', async (shopStatus, supplierStatus, kind) => {
    const { service } = build({
      shop: [linked('A', { status: shopStatus })],
      supplier: [{ order_id: 'A', buyer_ref: 'SG-1', status: supplierStatus }],
    });
    const { issues } = await service.compare();
    expect(issues).toMatchObject([{ kind, shop_order: { id: 'o1' }, supplier_order_ids: ['A'] }]);
  });

  it('judges a multi-quantity order by all of its parts', async () => {
    const shop = [{ quantity: 2, supplier_order_id: 'A', supplier_order_ids: ['A', 'B'] }];
    const part = (id: string, n: number, status: string) => ({ order_id: id, buyer_ref: `SG-1-${n}`, status });
    expect(await kinds(build({ shop, supplier: [part('A', 1, 'delivered'), part('B', 2, 'pending')] }).service)).toEqual([]);
    expect(await kinds(build({ shop, supplier: [part('A', 1, 'delivered'), part('B', 2, 'failed')] }).service)).toEqual(['supplier_partial']);
    expect(await kinds(build({ shop, supplier: [part('A', 1, 'delivered'), part('B', 2, 'delivered')] }).service)).toEqual(['supplier_delivered']);
  });

  it('finds a supplier order the shop never saved', async () => {
    const { service } = build({
      shop: [{ supplier_status: 'submitting', supplier_submitted_at: null }],
      supplier: [{ order_id: 'A', buyer_ref: 'SG-1', status: 'delivered', old: true }],
    });
    expect((await service.compare()).issues).toMatchObject([{ kind: 'not_linked', shop_order: { id: 'o1' }, supplier_order_ids: ['A'] }]);
  });

  it('reports a submit nobody can confirm', async () => {
    const { service } = build({ shop: [{ supplier_status: 'submitting', supplier_submitted_at: null }] });
    expect(await kinds(service)).toEqual(['submit_unknown']);
  });

  it('ignores the failed first attempt of a retried order, but not a delivered one', async () => {
    const shop = [linked('NEW', { supplier_attempt: 2 })];
    const now = { order_id: 'NEW', buyer_ref: 'SG-1-R2', status: 'pending' };
    expect(await kinds(build({ shop, supplier: [now, { order_id: 'OLD', buyer_ref: 'SG-1', status: 'failed' }] }).service)).toEqual([]);
    expect(await kinds(build({ shop, supplier: [now, { order_id: 'OLD', buyer_ref: 'SG-1', status: 'delivered' }] }).service)).toEqual(['not_linked']);
  });

  it('finds orders that exist on only one side', async () => {
    const { service } = build({
      shop: [linked('GONE')],
      supplier: [{ order_id: 'X', buyer_ref: 'made-by-hand', status: 'delivered' }],
    });
    expect((await kinds(service)).toSorted()).toEqual(['not_at_supplier', 'not_in_shop']);
  });

  it('looks up an older supplier order before calling it missing', async () => {
    const { service } = build({ shop: [linked('A')], supplier: [{ order_id: 'A', buyer_ref: 'SG-1', status: 'pending', old: true }] });
    expect(await kinds(service)).toEqual([]);
  });
});
