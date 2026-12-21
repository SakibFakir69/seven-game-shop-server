import { createHmac } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  RechargeGamesApiError,
  RechargeGamesClient,
} from './rechargegames.client.js';

function signWebhook(secret: string, id: string, timestamp: string, rawBody: string): string {
  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64');
  const signature = createHmac('sha256', key)
    .update(`${id}.${timestamp}.${rawBody}`, 'utf8')
    .digest('base64');
  return `v1,${signature}`;
}

describe('RechargeGamesClient webhook verification', () => {
  const client = new RechargeGamesClient();
  const originalSecret = process.env.RECHARGEGAME_WEBHOOK_SECRET;

  afterEach(() => {
    if (originalSecret === undefined) delete process.env.RECHARGEGAME_WEBHOOK_SECRET;
    else process.env.RECHARGEGAME_WEBHOOK_SECRET = originalSecret;
  });

  it('accepts a correctly signed Standard Webhooks request', () => {
    const secret = `whsec_${Buffer.from('test-webhook-secret-key').toString('base64')}`;
    process.env.RECHARGEGAME_WEBHOOK_SECRET = secret;
    const now = 1_800_000_000;
    const id = 'msg_123';
    const timestamp = String(now);
    const body = JSON.stringify({ type: 'order.delivered', data: { order_id: 'RG-1' } });
    const signature = signWebhook(secret, id, timestamp, body);

    const result = client.verifyWebhook(
      body,
      { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': signature },
      now,
    );

    expect(result).toEqual({ valid: true });
  });

  it('rejects tampered bodies, wrong signatures and stale timestamps', () => {
    const secret = `whsec_${Buffer.from('test-webhook-secret-key').toString('base64')}`;
    process.env.RECHARGEGAME_WEBHOOK_SECRET = secret;
    const now = 1_800_000_000;
    const id = 'msg_123';
    const timestamp = String(now);
    const body = JSON.stringify({ type: 'order.delivered', data: { order_id: 'RG-1' } });
    const signature = signWebhook(secret, id, timestamp, body);
    const headers = { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': signature };

    expect(client.verifyWebhook(`${body} `, headers, now).valid).toBe(false);
    expect(
      client.verifyWebhook(
        body,
        { ...headers, 'webhook-signature': 'v1,not-the-right-signature' },
        now,
      ).valid,
    ).toBe(false);
    expect(client.verifyWebhook(body, headers, now + 6 * 60).valid).toBe(false);
    expect(client.verifyWebhook(body, { 'webhook-id': id }, now).valid).toBe(false);
  });

  it('rejects every webhook when the secret is not configured', () => {
    delete process.env.RECHARGEGAME_WEBHOOK_SECRET;
    const result = client.verifyWebhook(
      '{}',
      {
        'webhook-id': 'msg_1',
        'webhook-timestamp': String(Math.floor(Date.now() / 1000)),
        'webhook-signature': 'v1,abc',
      },
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/not configured/i);
  });
});

describe('RechargeGamesClient API calls', () => {
  const originalKey = process.env.RECHARGEGAME_API_KEY;

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalKey === undefined) delete process.env.RECHARGEGAME_API_KEY;
    else process.env.RECHARGEGAME_API_KEY = originalKey;
  });

  it('normalizes catalog payloads wrapped in data', () => {
    const catalog = RechargeGamesClient.normalizeCatalog({
      data: {
        currency: 'usd',
        categories: [
          {
            slug: 'mobile-legends',
            name: 'Mobile Legends',
            groups: [{ slug: 'global', products: [{ name: '86 Diamonds', price: 1.2, product_key: 'k' }] }],
          },
        ],
      },
    });
    expect(catalog.currency).toBe('USD');
    expect(catalog.categories).toHaveLength(1);
    expect(catalog.categories[0].slug).toBe('mobile-legends');
    expect(catalog.categories[0].groups?.[0].products?.[0].product_key).toBe('k');
  });

  it('normalizes the lightweight index games payload with product counts', () => {
    const catalog = RechargeGamesClient.normalizeCatalog({
      generated_at: '2026-12-20T00:00:00Z',
      games: [
        {
          slug: 'free-fire',
          name: 'Free Fire',
          kind: 'topup',
          regions: ['bangladesh', 'global'],
          products: 288,
        },
      ],
    });
    expect(catalog.categories).toHaveLength(1);
    expect(catalog.categories[0]).toMatchObject({
      slug: 'free-fire',
      name: 'Free Fire',
      kind: 'topup',
      productCount: 288,
    });
    expect(catalog.categories[0].products).toBeUndefined();
  });

  it('normalizes single-category and data-array responses', () => {
    const single = RechargeGamesClient.normalizeCatalog({
      data: {
        slug: 'mobile-legends',
        name: 'Mobile Legends',
        groups: [{ slug: 'global', products: [{ name: '86 Diamonds', price: 1.2, product_key: 'k' }] }],
      },
    });
    expect(single.categories).toHaveLength(1);
    expect(single.categories[0].slug).toBe('mobile-legends');

    const arrayData = RechargeGamesClient.normalizeCatalog({
      data: [{ slug: 'free-fire', name: 'Free Fire', products: [{ name: '100 Diamonds', price: 1, product_key: 'ff-100' }] }],
    });
    expect(arrayData.categories).toHaveLength(1);
    expect(arrayData.categories[0].slug).toBe('free-fire');
  });

  it('sends the API key only in the server-side X-API-Key header', async () => {
    process.env.RECHARGEGAME_API_KEY = 'gv_live_secret_test_key';
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          order_id: 'RG-ORDER-1',
          buyer_ref: 'SGS-1',
          status: 'pending',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = new RechargeGamesClient();

    const result = await client.createOrder({
      product: '86 Diamonds',
      product_key: 'game/mobile-legends/global/86 Diamonds',
      player_id: '12345',
      server_id: '2001',
      quantity: 1,
      buyer_ref: 'SGS-1',
      note: 'Order SGS-1',
    });

    expect(result.order_id).toBe('RG-ORDER-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.rechargegame.games/v1/orders');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers['X-API-Key']).toBe('gv_live_secret_test_key');
    expect(headers['User-Agent']).toBeTruthy();
    const sentBody = JSON.parse(String(init.body));
    expect(sentBody).toMatchObject({
      product_key: 'game/mobile-legends/global/86 Diamonds',
      product: '86 Diamonds',
      player_id: '12345',
      server_id: '2001',
      quantity: 1,
      buyer_ref: 'SGS-1',
    });
    expect(sentBody.test).toBeUndefined();
  });

  it('raises structured supplier errors without exposing credentials', async () => {
    process.env.RECHARGEGAME_API_KEY = 'gv_live_secret_test_key';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: 'out_of_stock', message: 'Product out of stock' } }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
    const client = new RechargeGamesClient();

    await expect(
      client.createOrder({
        product: '86 Diamonds',
        product_key: 'game/mobile-legends/global/86 Diamonds',
        player_id: '12345',
        quantity: 1,
        buyer_ref: 'SGS-2',
      }),
    ).rejects.toMatchObject({
      name: 'RechargeGamesApiError',
      status: 409,
      code: 'out_of_stock',
      message: 'Product out of stock',
    });
  });

  it('fails clearly when the API key is not configured', async () => {
    delete process.env.RECHARGEGAME_API_KEY;
    const client = new RechargeGamesClient();
    expect(client.isConfigured()).toBe(false);
    await expect(client.getBalance()).rejects.toBeInstanceOf(RechargeGamesApiError);
    expect(() => client.assertConfigured()).toThrow(/RECHARGEGAME_API_KEY/);
  });
});

describe('RechargeGamesClient order list', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  const reply = (body: unknown) => {
    vi.stubEnv('RECHARGEGAME_API_KEY', 'test-key');
    const fetchMock = vi.fn(async (_url: string) => new Response(JSON.stringify(body)));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };

  it.each([[[{ order_id: 'A' }]], [{ orders: [{ order_id: 'A' }] }], [{ data: [{ order_id: 'A' }] }]])(
    'reads %j',
    async (body) => {
      const fetchMock = reply(body);
      const orders = await new RechargeGamesClient().listOrders({ ids: ['A', 'B'], limit: 100 });
      expect(orders).toEqual([{ order_id: 'A' }]);
      expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get('ids')).toBe('A,B');
    },
  );

  it('rejects an unknown shape instead of treating it as no orders', async () => {
    reply({ something: 'else' });
    await expect(new RechargeGamesClient().listOrders({})).rejects.toMatchObject({ code: 'unexpected_response' });
  });
});
