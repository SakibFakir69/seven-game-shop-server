import { Injectable, Logger } from '@nestjs/common';

export interface PlayerLookupResult {
  /** `unavailable` means "could not check", never "the ID is wrong". */
  status: 'found' | 'not_found' | 'unavailable';
  username: string | null;
  region: string | null;
}

export interface LookupGame {
  slug: string;
  supplier_game_slug?: string | null;
}

const TIMEOUT_MS = 8_000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 500;

const UNAVAILABLE: PlayerLookupResult = {
  status: 'unavailable',
  username: null,
  region: null,
};
const NOT_FOUND: PlayerLookupResult = { ...UNAVAILABLE, status: 'not_found' };

const FREE_FIRE = /^(ff|free-?fire)(-|$)/;

const ROBLOX = /^roblox(-|$)/;

const CODASHOP_URL = 'https://order-sg.codashop.com/initPayment.action';

/** Our game slugs -> Neferbyte paths (https://neferbyte.com/docs/). */
const NEFERBYTE_GAMES: Record<string, { path: string; server?: boolean }> = {
  mlbb: { path: 'mobile-legends', server: true },
  'mobile-legends': { path: 'mobile-legends', server: true },
  'mobile-legends-bang-bang': { path: 'mobile-legends', server: true },
  pubg: { path: 'pubgm-global' },
  'pubg-mobile': { path: 'pubgm-global' },
  'pubg-mobile-lite': { path: 'pubgm-lite' },
  bgmi: { path: 'bgmi' },
  codm: { path: 'cod-mobile' },
  'call-of-duty-mobile': { path: 'cod-mobile' },
  'honor-of-kings': { path: 'honor-of-kings' },
  'arena-of-valor': { path: 'arena-of-valor' },
  'blood-strike': { path: 'blood-strike' },
  'arena-breakout': { path: 'arena-breakout' },
  'delta-force': { path: 'dfm' },
  'magic-chess-go-go': { path: 'mcgg' },
  'whiteout-survival': { path: 'whiteoutsurvival' },
};

/** Free HoYoverse lookups (https://github.com/EnkaNetwork/API-docs). */
const ENKA_GAMES: Record<string, string> = {
  genshin: 'uid',
  'genshin-impact': 'uid',
  hsr: 'hsr/uid',
  'honkai-star-rail': 'hsr/uid',
  zzz: 'zzz/uid',
  'zenless-zone-zero': 'zzz/uid',
};

/**
 * Finds the real in-game name behind a player ID.
 * Free without a key: Free Fire (the supplier's public check), Mobile Legends
 * (Codashop's ID check, then a community API), Roblox (its own Users API) and Genshin / Star Rail / ZZZ (Enka). The other games need a
 * NEFERBYTE_API_KEY; without it they are reported as unavailable.
 */
@Injectable()
export class PlayerLookupService {
  private readonly logger = new Logger(PlayerLookupService.name);
  private readonly cache = new Map<
    string,
    { expiresAt: number; value: PlayerLookupResult }
  >();

  /** The provider asks for one retry before trusting a "not found". */
  retryDelayMs = 2_000;

  async lookup(
    game: LookupGame,
    playerId: string,
    serverId?: string | null,
  ): Promise<PlayerLookupResult> {
    const slugs = [game.supplier_game_slug, game.slug]
      .filter((slug): slug is string => Boolean(slug))
      .map((slug) => slug.toLowerCase());
    const key = [slugs[0], playerId, serverId ?? ''].join('|');
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.value;

    const result = await this.fetchPlayer(slugs, playerId, serverId);
    if (result.status === 'found') {
      if (this.cache.size >= CACHE_MAX) {
        this.cache.delete(this.cache.keys().next().value!);
      }
      this.cache.set(key, {
        value: result,
        expiresAt: Date.now() + CACHE_TTL_MS,
      });
    }
    return result;
  }

  private async fetchPlayer(
    slugs: string[],
    playerId: string,
    serverId?: string | null,
  ): Promise<PlayerLookupResult> {
    if (slugs.some((slug) => FREE_FIRE.test(slug))) {
      const result = await this.checkFreeFire(playerId);
      return result.status === 'unavailable'
        ? this.checkNeferbyte('ff-global', [playerId])
        : result;
    }
    if (slugs.some((slug) => ROBLOX.test(slug))) return this.checkRoblox(playerId);

    const enkaPath = slugs.map((slug) => ENKA_GAMES[slug]).find(Boolean);
    if (enkaPath) return this.checkEnka(enkaPath, playerId);

    const target = slugs.map((slug) => NEFERBYTE_GAMES[slug]).find(Boolean);
    if (!target) return UNAVAILABLE;
    if (!target.server) return this.checkNeferbyte(target.path, [playerId]);
    if (!serverId) return UNAVAILABLE;
    // A shop that pays for the documented service should not depend on the
    // community one.
    if ((process.env.NEFERBYTE_API_KEY ?? '').trim()) {
      return this.checkNeferbyte(target.path, [playerId, serverId]);
    }
    // Free: Codashop's own ID check first, the community API as a backup.
    const coda = await this.checkCodashopMobileLegends(playerId, serverId);
    return coda.status === 'unavailable'
      ? this.checkMobileLegends(playerId, serverId)
      : coda;
  }

  /**
   * Roblox's own public Users API (free, no key). A number is a user ID;
   * anything else is a username.
   */
  private async checkRoblox(playerId: string): Promise<PlayerLookupResult> {
    const id = playerId.trim();
    if (/^\d{1,19}$/.test(id)) {
      const body = await this.getJson(`https://users.roblox.com/v1/users/${id}`);
      if (Array.isArray(body?.errors) && body.errors.some((e: any) => e?.code === 3)) return NOT_FOUND;
      return this.robloxName(body);
    }
    let body: Record<string, any> | null = null;
    try {
      const response = await fetch('https://users.roblox.com/v1/usernames/users', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ usernames: [id], excludeBannedUsers: true }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const parsed: unknown = await response.json();
      body = parsed && typeof parsed === 'object' ? (parsed as Record<string, any>) : null;
    } catch (error) {
      this.logger.warn(`Roblox lookup failed: ${error instanceof Error ? error.message : String(error)}`);
      return UNAVAILABLE;
    }
    if (Array.isArray(body?.data)) {
      return body.data.length === 0 ? NOT_FOUND : this.robloxName(body.data[0]);
    }
    return UNAVAILABLE;
  }

  /** Shows "Display name (@username)" when the two differ. */
  private robloxName(user: Record<string, any> | null | undefined): PlayerLookupResult {
    const name = typeof user?.name === 'string' ? user.name.trim() : '';
    const display = typeof user?.displayName === 'string' ? user.displayName.trim() : '';
    if (!name) return UNAVAILABLE;
    return this.found(display && display !== name ? `${display} (@${name})` : name);
  }

  /**
   * Codashop checks a Mobile Legends ID before a purchase and returns the
   * in-game name. Free and widely used, but unofficial: any surprise answer
   * is "could not check", never "wrong ID", so checkout is never blocked.
   */
  private async checkCodashopMobileLegends(
    playerId: string,
    serverId: string,
  ): Promise<PlayerLookupResult> {
    const form = new URLSearchParams({
      'voucherPricePoint.id': '4150',
      'voucherPricePoint.price': '1565.0',
      'voucherPricePoint.variablePrice': '0',
      'user.userId': playerId,
      'user.zoneId': serverId,
      voucherTypeName: 'MOBILE_LEGENDS',
      shopLang: 'en_SG',
    });
    let body: Record<string, any> | null = null;
    try {
      const response = await fetch(CODASHOP_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: 'https://www.codashop.com',
          Referer: 'https://www.codashop.com/',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const parsed: unknown = await response.json();
      body = parsed && typeof parsed === 'object' ? (parsed as Record<string, any>) : null;
    } catch (error) {
      this.logger.warn(
        `Codashop lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return UNAVAILABLE;
    }
    const name = body?.confirmationFields?.username ?? body?.result?.username;
    if (!body?.errorCode && typeof name === 'string' && name.trim()) {
      let decoded = name;
      try {
        decoded = decodeURIComponent(name.replace(/\+/g, ' '));
      } catch {
        decoded = name;
      }
      return this.found(decoded, body?.confirmationFields?.country);
    }
    if (body?.errorCode && /invalid|not found|tidak|wrong|incorrect/i.test(String(body.errorMsg ?? ''))) {
      return NOT_FOUND;
    }
    return UNAVAILABLE;
  }

  private async getJson(
    url: string,
    headers: Record<string, string> = {},
  ): Promise<Record<string, any> | null> {
    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/json', ...headers },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const body: unknown = await response.json();
      return body && typeof body === 'object' ? body : null;
    } catch (error) {
      this.logger.warn(
        `Player lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private found(username: unknown, region?: unknown): PlayerLookupResult {
    const name = typeof username === 'string' ? username.trim() : '';
    if (!name) return UNAVAILABLE;
    return {
      status: 'found',
      username: name.slice(0, 100),
      region: typeof region === 'string' && region ? region : null,
    };
  }

  private async checkFreeFire(playerId: string): Promise<PlayerLookupResult> {
    const base = (
      process.env.RECHARGEGAME_API_BASE_URL || 'https://api.rechargegame.games'
    ).replace(/\/+$/, '');
    const query = new URLSearchParams({ game: 'free-fire', uid: playerId });
    const body = await this.getJson(`${base}/v1/region-check?${query}`);
    if (body?.status === 'UID_NOT_FOUND') return NOT_FOUND;
    return this.found(body?.nickname, body?.region);
  }

  private async checkEnka(
    path: string,
    playerId: string,
  ): Promise<PlayerLookupResult> {
    const body = await this.getJson(
      `https://enka.network/api/${path}/${encodeURIComponent(playerId)}?info`,
      // The provider asks every client to identify itself.
      { 'User-Agent': 'topup-server/1.0' },
    );
    if (body?.code === 'not_found' || body?.code === 'wrong_uid') {
      return NOT_FOUND;
    }
    return this.found(
      body?.playerInfo?.nickname ??
        body?.detailInfo?.nickname ??
        body?.PlayerInfo?.SocialDetail?.ProfileDetail?.Nickname,
    );
  }

  /**
   * Community API with no uptime promise. It crashes on an unknown ID, which
   * looks the same as an outage, so it can never report "not found".
   */
  private async checkMobileLegends(
    playerId: string,
    serverId: string,
  ): Promise<PlayerLookupResult> {
    const query = new URLSearchParams({ id: playerId, server: serverId });
    const body = await this.getJson(
      `https://api.isan.eu.org/nickname/ml?${query}`,
    );
    return this.found(body?.name, body?.country);
  }

  private async checkNeferbyte(
    path: string,
    ids: string[],
  ): Promise<PlayerLookupResult> {
    const apiKey = (process.env.NEFERBYTE_API_KEY ?? '').trim();
    if (!apiKey) return UNAVAILABLE;

    const url = `https://api.neferbyte.com/game-id-checker/${[path, ...ids.map(encodeURIComponent)].join('/')}`;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
      }
      const body = await this.getJson(url, { 'x-api-key': apiKey });
      if (body?.success === true) return this.found(body.data?.username);
      if (!/can.t find a username/i.test(String(body?.msg ?? ''))) {
        if (body?.msg) this.logger.warn(`Player lookup refused: ${body.msg}`);
        return UNAVAILABLE;
      }
    }
    return NOT_FOUND;
  }
}
