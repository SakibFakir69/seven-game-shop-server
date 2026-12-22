import { beforeEach, describe, expect, it, vi } from 'vitest';

import { UsersService } from './users.service.js';
import type { UpdateSettingsDto } from './dto/update-settings.dto.js';

const h = vi.hoisted(() => ({
  from: vi.fn(),
  signOut: vi.fn(),
  upserts: [] as Array<{ table: string; row: any; options?: any }>,
}));

vi.mock('../supabase/supabase-admin.util.js', () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => h.from(table),
    auth: { admin: { signOut: h.signOut } },
  }),
}));

type Result = { data?: any; error?: any };

/** Queue per-table results shared across calls; a queue of one is reused. */
function queueResults(map: Record<string, Result[]>) {
  const queues: Record<string, Result[]> = {};
  for (const [table, results] of Object.entries(map)) {
    queues[table] = [...results];
  }

  h.from.mockImplementation((table: string) => {
    const queue = queues[table] ?? [{ data: null, error: null }];
    const next = (): Result => (queue.length > 1 ? queue.shift()! : queue[0]);

    const chain: any = {
      select: () => chain,
      eq: () => chain,
      not: () => chain,
      in: () => chain,
      order: () => chain,
      range: () => chain,
      delete: () => chain,
      upsert: (row: any, options?: any) => {
        h.upserts.push({ table, row, options });
        return chain;
      },
      maybeSingle: async () => next(),
      single: async () => next(),
      // Supabase builders are thenables — the mock mirrors that.
      // eslint-disable-next-line unicorn/no-thenable
      then: (onFulfilled: any, onRejected: any) =>
        Promise.resolve(next()).then(onFulfilled, onRejected),
    };
    return chain;
  });
}

beforeEach(() => {
  h.from.mockReset();
  h.signOut.mockReset();
  h.upserts.length = 0;
  h.signOut.mockResolvedValue({ error: null });
});

const GAME_ROWS = [
  {
    id: 'g1',
    name: 'Mobile Legends',
    slug: 'mlbb',
    description: null,
    image_url: null,
    is_active: true,
    display_order: 0,
    requires_uid: true,
    requires_server_id: false,
  },
  {
    id: 'g2',
    name: 'Free Fire',
    slug: 'free-fire',
    description: null,
    image_url: null,
    is_active: true,
    display_order: 1,
    requires_uid: true,
    requires_server_id: false,
  },
];

function livePack(gameId: string) {
  return { game_id: gameId, name: 'Pack', region: 'Global', is_active: true, is_published: true, supplier_available: true, selling_price: 100 };
}

describe('UsersService listGames', () => {
  it('leaves out games with nothing to buy', async () => {
    queueResults({
      user_games: [{ data: [{ game_id: 'g1', created_at: '2026-12-19T10:00:00Z' }], error: null }],
      orders: [{ data: [{ game_id: 'g2' }], error: null }],
      games: [{ data: GAME_ROWS, error: null }],
      packages: [{ data: [livePack('g2'), { ...livePack('g1'), selling_price: 0 }], error: null }],
    });
    const { data } = await new UsersService().listGames('user-1');
    expect(data.map((g: any) => g.id)).toEqual(['g2']);
  });

  it('merges saved games with games from order history', async () => {
    queueResults({
      user_games: [{ data: [{ game_id: 'g1', created_at: '2026-12-19T10:00:00Z' }], error: null }],
      orders: [{ data: [{ game_id: 'g1' }, { game_id: 'g2' }], error: null }],
      games: [{ data: GAME_ROWS, error: null }],
      packages: [{ data: [livePack('g1'), livePack('g2')], error: null }],
    });

    const service = new UsersService();
    const { data } = await service.listGames('user-1');

    expect(data).toHaveLength(2);
    expect(data[0]).toMatchObject({ id: 'g1', source: 'saved' });
    expect(data[1]).toMatchObject({ id: 'g2', source: 'orders' });
    // Saved games sort ahead of order-derived ones.
    expect(data[0].source).toBe('saved');
  });

  it('still returns order history when user_games is unavailable', async () => {
    queueResults({
      user_games: [{ data: null, error: { message: 'relation does not exist' } }],
      orders: [{ data: [{ game_id: 'g2' }], error: null }],
      games: [{ data: [GAME_ROWS[1]], error: null }],
      packages: [{ data: [livePack('g2')], error: null }],
    });

    const service = new UsersService();
    const { data } = await service.listGames('user-1');

    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ id: 'g2', source: 'orders' });
  });

  it('returns an empty shelf when the customer has no games', async () => {
    queueResults({
      user_games: [{ data: [], error: null }],
      orders: [{ data: [], error: null }],
    });

    const service = new UsersService();
    const { data } = await service.listGames('user-1');

    expect(data).toEqual([]);
    // No games query needed at all.
    expect(h.from).not.toHaveBeenCalledWith('games');
  });
});

describe('UsersService addGame', () => {
  it('upserts an active game for the customer', async () => {
    queueResults({
      games: [{ data: { id: 'g1', is_active: true }, error: null }],
      user_games: [{ data: null, error: null }],
    });

    const service = new UsersService();
    const result = await service.addGame('user-1', 'g1');

    expect(result).toEqual({ ok: true, gameId: 'g1' });
    expect(h.upserts[0]).toMatchObject({
      table: 'user_games',
      row: { user_id: 'user-1', game_id: 'g1' },
      options: { onConflict: 'user_id,game_id', ignoreDuplicates: true },
    });
  });

  it('rejects unknown or inactive games', async () => {
    queueResults({
      games: [{ data: { id: 'g1', is_active: false }, error: null }],
    });

    const service = new UsersService();
    await expect(service.addGame('user-1', 'g1')).rejects.toThrow('Game not found');
    expect(h.upserts).toHaveLength(0);
  });

  it('surfaces a clear error when the save fails', async () => {
    queueResults({
      games: [{ data: { id: 'g1', is_active: true }, error: null }],
      user_games: [{ data: null, error: { message: 'boom' } }],
    });

    const service = new UsersService();
    await expect(service.addGame('user-1', 'g1')).rejects.toThrow(
      'Unable to save your game right now',
    );
  });
});

describe('UsersService settings', () => {
  it('reads defaults when no settings row exists yet', async () => {
    queueResults({
      user_settings: [{ data: null, error: null }],
    });

    const service = new UsersService();
    const { preferences } = await service.getSettings('user-1');

    expect(preferences.notify).toEqual({
      orderUpdates: true,
      promotions: true,
      announcements: true,
    });
  });

  it('reads defaults when the settings table is missing', async () => {
    queueResults({
      user_settings: [{ data: null, error: { message: 'relation does not exist' } }],
    });

    const service = new UsersService();
    const { preferences } = await service.getSettings('user-1');

    expect(preferences.notify.orderUpdates).toBe(true);
  });

  it('merges stored preferences over the defaults', async () => {
    queueResults({
      user_settings: [
        { data: { preferences: { notify: { promotions: false } } }, error: null },
      ],
    });

    const service = new UsersService();
    const { preferences } = await service.getSettings('user-1');

    expect(preferences.notify).toEqual({
      orderUpdates: true,
      promotions: false,
      announcements: true,
    });
  });

  it('persists only known keys and keeps the rest untouched', async () => {
    queueResults({
      user_settings: [
        // read (existing) …
        {
          data: {
            preferences: {
              notify: { orderUpdates: false, promotions: true, announcements: true },
            },
          },
          error: null,
        },
        // … then the upsert result.
        { data: { preferences: {} }, error: null },
      ],
    });

    const service = new UsersService();
    const dto = {
      notify: { promotions: false, injected: 'not allowed' },
    } as unknown as UpdateSettingsDto;

    const { preferences } = await service.saveSettings('user-1', dto);

    const saved = h.upserts[0].row.preferences;
    expect(saved).toEqual({
      notify: { orderUpdates: false, promotions: false, announcements: true },
    });
    expect((saved.notify as Record<string, unknown>).injected).toBeUndefined();
    expect(h.upserts[0].row.user_id).toBe('user-1');
    // saveSettings returns the stored preferences.
    expect(preferences.notify.promotions).toBe(false);
  });

  it('reports a clear error when saving fails', async () => {
    queueResults({
      user_settings: [
        { data: null, error: null },
        { data: null, error: { message: 'relation does not exist' } },
      ],
    });

    const service = new UsersService();
    await expect(service.saveSettings('user-1', {} as UpdateSettingsDto)).rejects.toThrow(
      'Unable to save settings right now',
    );
  });
});

describe('UsersService revokeAllSessions', () => {
  it('revokes every session with the customer token and global scope', async () => {
    const service = new UsersService();
    const result = await service.revokeAllSessions('the-access-token');

    expect(result).toEqual({ ok: true });
    expect(h.signOut).toHaveBeenCalledWith('the-access-token', 'global');
  });

  it('fails loudly when GoTrue rejects the revocation', async () => {
    h.signOut.mockResolvedValue({ error: { message: 'invalid JWT' } });

    const service = new UsersService();
    await expect(service.revokeAllSessions('bad')).rejects.toThrow(
      'Unable to sign out other sessions right now',
    );
  });
});
