import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';

const DEFAULT_BASE_URL = 'https://api.rechargegame.games';
const REQUEST_TIMEOUT_MS = 20_000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

export interface RechargeGamesProduct {
  name?: string;
  price?: number | string;
  product_key?: string;
  key?: string;
  id?: string | number;
  product_id?: string | number;
  sku?: string;
  delivery?: string;
  out_of_stock?: boolean;
  [key: string]: unknown;
}

export interface RechargeGamesGroup {
  slug?: string;
  name?: string;
  region?: string;
  products?: RechargeGamesProduct[];
  [key: string]: unknown;
}

export interface RechargeGamesInput {
  name?: string;
  required?: boolean;
  choices?: string[];
  [key: string]: unknown;
}

export interface RechargeGamesCategory {
  slug: string;
  name?: string;
  kind?: string;
  inputs?: RechargeGamesInput[];
  groups?: RechargeGamesGroup[];
  products?: RechargeGamesProduct[];
  /** Product count supplied by the lightweight index endpoint (`games[].products`). */
  productCount?: number;
  [key: string]: unknown;
}

export interface RechargeGamesCatalog {
  currency: string;
  categories: RechargeGamesCategory[];
}

export interface RechargeGamesOrderPayload {
  product: string;
  product_key: string;
  /** Required for top-ups; gift cards and code-delivered packs have none. */
  player_id?: string;
  server_id?: string;
  /** Subscription packs: the customer's account login. */
  account_email?: string;
  account_password?: string;
  region?: string;
  quantity: number;
  buyer_ref: string;
  note?: string;
  extra?: Record<string, unknown>;
  test?: boolean;
}

export interface RechargeGamesOrder {
  order_id: string;
  buyer_ref?: string | null;
  status?: string;
  product?: string;
  region?: string | null;
  quantity?: number;
  player_id?: string | null;
  server_id?: string | null;
  delivery_note?: string | null;
  failure_reason?: string | null;
  price_usdt?: string | number | null;
  test?: boolean;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface RechargeGamesOrderQuery {
  status?: string;
  /** Unix seconds. */
  since?: number;
  limit?: number;
  ids?: string[];
  buyerRefs?: string[];
}

export interface RechargeGamesWallet {
  balance_usdt?: string;
  balance_micro?: number;
  ledger?: Array<{
    at?: number | string;
    kind?: string;
    amount?: string | number;
    balance_after?: string | number;
    ref?: string | null;
    note?: string | null;
  }>;
}

export interface RechargeGamesBatchResult {
  results?: Array<{
    index?: number;
    part?: number;
    buyer_ref?: string;
    http_status?: number;
    result?: string;
    order?: RechargeGamesOrder;
    error?: { code?: string; message?: string };
  }>;
  summary?: { created?: number; existing?: number; failed?: number };
  order_id?: string;
  status?: string;
  [key: string]: unknown;
}

export class RechargeGamesApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(message: string, status: number, code: string, details?: unknown) {
    super(message);
    this.name = 'RechargeGamesApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * Server-only RechargeGames client. The API key is read from the environment
 * and never returned in any response.
 */
@Injectable()
export class RechargeGamesClient {
  private readonly logger = new Logger(RechargeGamesClient.name);
  private readonly cache = new Map<
    string,
    { expiresAt: number; value: unknown }
  >();

  isConfigured(): boolean {
    return Boolean(this.apiKey());
  }

  apiBaseUrl(): string {
    return (process.env.RECHARGEGAME_API_BASE_URL || DEFAULT_BASE_URL).replace(
      /\/+$/,
      '',
    );
  }

  private apiKey(): string {
    return (process.env.RECHARGEGAME_API_KEY ?? '').trim();
  }

  private async request<T>(
    path: string,
    options: {
      method?: 'GET' | 'POST';
      body?: unknown;
      query?: Record<string, string>;
    } = {},
  ): Promise<T> {
    const key = this.apiKey();
    if (!key) {
      throw new RechargeGamesApiError(
        'RechargeGames API key is not configured on the server (RECHARGEGAME_API_KEY).',
        0,
        'not_configured',
      );
    }

    const url = new URL(`${this.apiBaseUrl()}${path}`);
    if (options.query) {
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined && v !== '') url.searchParams.set(k, v);
      }
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-API-Key': key,
      'User-Agent': 'SevenGameShop/1.0',
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    let response: Response;
    try {
      response = await fetch(url.toString(), {
        method: options.method ?? 'GET',
        headers,
        body:
          options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
        cache: 'no-store',
      });
    } catch (error) {
      const aborted =
        error instanceof Error &&
        (error.name === 'AbortError' || /aborted|timeout/i.test(error.message));
      throw new RechargeGamesApiError(
        aborted
          ? 'RechargeGames API request timed out.'
          : 'Unable to reach the RechargeGames API.',
        0,
        aborted ? 'timeout' : 'network_error',
        error,
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    if (!response.ok) {
      const payload = data as
        | { error?: { code?: string; message?: string }; message?: string }
        | string
        | null;
      const errObj =
        payload && typeof payload === 'object' && !Array.isArray(payload)
          ? (payload as { error?: { code?: string; message?: string }; message?: string }).error
          : undefined;
      const message =
        errObj?.message ||
        (payload && typeof payload === 'object' && !Array.isArray(payload)
          ? (payload as { message?: string }).message
          : undefined) ||
        (typeof payload === 'string' && payload && !payload.startsWith('<')
          ? payload
          : `RechargeGames API returned HTTP ${response.status}`);
      const code = errObj?.code || `http_${response.status}`;
      throw new RechargeGamesApiError(message, response.status, code, data);
    }

    return data as T;
  }

  private cached<T>(key: string, force: boolean, loader: () => Promise<T>): Promise<T> {
    if (!force) {
      const hit = this.cache.get(key);
      if (hit && hit.expiresAt > Date.now()) {
        return Promise.resolve(hit.value as T);
      }
    }
    return loader().then((value) => {
      this.cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
      return value;
    });
  }

  static normalizeCatalog(payload: unknown): RechargeGamesCatalog {
    const root =
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : {};
    const nested =
      root.data && typeof root.data === 'object' && !Array.isArray(root.data)
        ? (root.data as Record<string, unknown>)
        : root;
    const rawGames = Array.isArray(nested.games)
      ? nested.games
      : Array.isArray(root.games)
        ? root.games
        : null;
    let rawCategories: unknown[] = [];
    if (Array.isArray(nested.categories)) rawCategories = nested.categories;
    else if (Array.isArray(root.categories)) rawCategories = root.categories;
    else if (rawGames) rawCategories = rawGames;
    else if (Array.isArray(root.data)) rawCategories = root.data;
    else if (Array.isArray(payload)) rawCategories = payload;
    else if (
      nested &&
      (Array.isArray(nested.groups) || Array.isArray(nested.products)) &&
      (typeof nested.slug === 'string' ||
        typeof nested.game === 'string' ||
        typeof nested.id === 'string')
    ) {
      // Some single-game responses return the category object directly.
      rawCategories = [nested];
    }
    const currency =
      typeof nested.currency === 'string' && nested.currency.trim()
        ? nested.currency.trim().toUpperCase()
        : typeof root.currency === 'string' && root.currency.trim()
          ? root.currency.trim().toUpperCase()
          : 'USD';

    const categories: RechargeGamesCategory[] = [];
    for (const raw of rawCategories) {
      if (!raw || typeof raw !== 'object') continue;
      const cat = raw as Record<string, unknown>;
      const slug = String(cat.slug ?? cat.game ?? cat.id ?? '').trim();
      if (!slug) continue;
      const productCount = Array.isArray(cat.groups)
        ? undefined
        : typeof cat.productCount === 'number'
          ? cat.productCount
          : typeof cat.products === 'number'
            ? cat.products
            : undefined;
      categories.push({
        ...cat,
        slug,
        name: typeof cat.name === 'string' ? cat.name : undefined,
        kind: typeof cat.kind === 'string' ? cat.kind : undefined,
        groups: Array.isArray(cat.groups)
          ? (cat.groups as RechargeGamesGroup[])
          : undefined,
        products: Array.isArray(cat.products)
          ? (cat.products as RechargeGamesProduct[])
          : undefined,
        ...(productCount !== undefined ? { productCount } : {}),
      });
    }

    return { currency, categories };
  }

  async ping(): Promise<unknown> {
    return this.request('/v1/ping');
  }

  async getBalance(): Promise<RechargeGamesWallet> {
    return this.request('/v1/balance');
  }

  async fetchIndex(force = false): Promise<RechargeGamesCatalog> {
    return this.cached('index', force, async () => {
      const payload = await this.request<unknown>('/v1/products');
      return RechargeGamesClient.normalizeCatalog(payload);
    });
  }

  async fetchCatalog(force = false): Promise<RechargeGamesCatalog> {
    return this.cached('all', force, async () => {
      const payload = await this.request<unknown>('/v1/products', {
        query: { all: 'true' },
      });
      return RechargeGamesClient.normalizeCatalog(payload);
    });
  }

  async fetchGame(slug: string, force = false): Promise<RechargeGamesCatalog> {
    const safe = slug.trim().toLowerCase();
    return this.cached(`game:${safe}`, force, async () => {
      const payload = await this.request<unknown>('/v1/products', {
        query: { game: safe },
      });
      return RechargeGamesClient.normalizeCatalog(payload);
    });
  }

  async createOrder(
    payload: RechargeGamesOrderPayload,
  ): Promise<RechargeGamesBatchResult> {
    const body: Record<string, unknown> = {
      product: payload.product,
      product_key: payload.product_key,
      quantity: payload.quantity,
      buyer_ref: payload.buyer_ref,
    };
    if (payload.player_id) body.player_id = payload.player_id;
    if (payload.server_id) body.server_id = payload.server_id;
    if (payload.account_email) body.account_email = payload.account_email;
    if (payload.account_password) body.account_password = payload.account_password;
    if (payload.region) body.region = payload.region;
    if (payload.note) body.note = payload.note;
    if (payload.extra) body.extra = payload.extra;
    if (payload.test === true) body.test = true;

    return this.request<RechargeGamesBatchResult>('/v1/orders', {
      method: 'POST',
      body,
    });
  }

  async getOrder(orderId: string): Promise<RechargeGamesOrder> {
    return this.request<RechargeGamesOrder>(
      `/v1/orders/${encodeURIComponent(orderId)}`,
    );
  }

  /** Newest first, at most 500. The supplier leaves unknown IDs out. */
  async listOrders(
    query: RechargeGamesOrderQuery,
  ): Promise<RechargeGamesOrder[]> {
    const payload = await this.request<any>('/v1/orders', {
      query: {
        status: query.status ?? '',
        since: query.since ? String(query.since) : '',
        limit: query.limit ? String(query.limit) : '',
        ids: (query.ids ?? []).join(','),
        buyer_ref: (query.buyerRefs ?? []).join(','),
      },
    });
    // The supplier's docs do not show how the list is wrapped.
    const orders = [payload, payload?.orders, payload?.data, payload?.results].find(
      Array.isArray,
    );
    if (!orders) {
      throw new RechargeGamesApiError(
        'RechargeGames returned an order list in an unknown format.',
        0,
        'unexpected_response',
      );
    }
    return orders;
  }

  /**
   * Standard Webhooks verification:
   * HMAC-SHA256(secret, `${webhook-id}.${webhook-timestamp}.${rawBody}`).
   * Secret is `whsec_<base64>`; the key is the base64-decoded part.
   */
  verifyWebhook(
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
    nowSeconds = Math.floor(Date.now() / 1000),
  ): { valid: boolean; reason?: string } {
    const secret = (process.env.RECHARGEGAME_WEBHOOK_SECRET ?? '').trim();
    if (!secret) return { valid: false, reason: 'Webhook secret not configured' };

    const headerValue = (name: string): string => {
      const raw = headers[name] ?? headers[name.toLowerCase()];
      if (Array.isArray(raw)) return raw[0] ?? '';
      return raw ?? '';
    };

    const id = headerValue('webhook-id');
    const timestamp = headerValue('webhook-timestamp');
    const signature = headerValue('webhook-signature');
    if (!id || !timestamp || !signature) {
      return { valid: false, reason: 'Missing webhook signature headers' };
    }

    const ts = Number(timestamp);
    if (
      !Number.isFinite(ts) ||
      Math.abs(nowSeconds - ts) > WEBHOOK_TOLERANCE_SECONDS
    ) {
      return { valid: false, reason: 'Webhook timestamp outside tolerance' };
    }

    const encodedKey = secret.startsWith('whsec_') ? secret.slice(6) : secret;
    const key = Buffer.from(encodedKey, 'base64');
    const expected = createHmac('sha256', key)
      .update(`${id}.${timestamp}.${rawBody}`, 'utf8')
      .digest('base64');
    const expectedBuf = Buffer.from(expected, 'utf8');

    const candidates = signature
      .split(' ')
      .flatMap((part) => part.split(','))
      .map((part) => part.trim())
      .filter(Boolean);
    // Signatures are formatted as `v1,<base64>` tokens separated by spaces.
    const tokens = signature.split(' ');
    let matched = false;
    for (const token of tokens) {
      const [version, value] = token.split(',', 2);
      if (version !== 'v1' || !value) continue;
      const valueBuf = Buffer.from(value, 'utf8');
      if (
        valueBuf.length === expectedBuf.length &&
        timingSafeEqual(valueBuf, expectedBuf)
      ) {
        matched = true;
        break;
      }
    }
    // Also tolerate a bare base64 signature header.
    if (!matched && candidates.length === 1 && !signature.includes(',')) {
      const valueBuf = Buffer.from(candidates[0], 'utf8');
      matched =
        valueBuf.length === expectedBuf.length &&
        timingSafeEqual(valueBuf, expectedBuf);
    }

    return matched
      ? { valid: true }
      : { valid: false, reason: 'Invalid webhook signature' };
  }

  assertConfigured(): void {
    if (!this.isConfigured()) {
      throw new BadRequestException(
        'RechargeGames API key is not configured on the server. Set RECHARGEGAME_API_KEY in the server environment.',
      );
    }
  }

  /** Last 4 characters only — for optional server-side diagnostics. */
  keyFingerprint(): string {
    const key = this.apiKey();
    return key ? `…${key.slice(-4)} (${key.length} chars)` : 'not set';
  }
}
