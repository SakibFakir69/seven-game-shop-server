import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';

import { SupabaseService } from '../supabase/supabase.service.js';
import { PlayersService } from './players.service.js';

type GameRow = {
  id: string;
  name: string;
  slug: string;
  is_active: boolean;
  is_published?: boolean;
  requires_uid: boolean;
  requires_server_id: boolean;
};

const MLBB: GameRow = {
  id: '38c3d6f8-a8b0-4663-9558-2c4a6ac1e017',
  name: 'mlbb',
  slug: 'mlbb',
  is_active: true,
  is_published: true,
  requires_uid: true,
  requires_server_id: false,
};

function supabaseWith(game: GameRow | null): SupabaseService {
  const chain = {
    select: () => chain,
    eq: () => chain,
    maybeSingle: async () => ({ data: game, error: null }),
  };
  const client = { from: () => chain };
  return { client } as unknown as SupabaseService;
}

async function buildService(game: GameRow | null): Promise<PlayersService> {
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      PlayersService,
      { provide: SupabaseService, useValue: supabaseWith(game) },
    ],
  }).compile();

  return module.get(PlayersService);
}

describe('PlayersService', () => {
  it('verifies a well-formed UID and returns the canonical game name', async () => {
    const service = await buildService(MLBB);

    const result = await service.verify(
      { gameId: MLBB.id, playerId: '123456789' },
      'customer-1',
    );

    expect(result.verified).toBe(true);
    expect(result.game.name).toBe('mlbb');
    expect(result.playerId).toBe('123456789');
  });

  it('rejects a UID that does not match the game rule', async () => {
    const service = await buildService(MLBB);

    await expect(
      service.verify({ gameId: MLBB.id, playerId: 'abc' }, 'customer-1'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('requires a UID when the game asks for one', async () => {
    const service = await buildService(MLBB);

    await expect(
      service.verify({ gameId: MLBB.id }, 'customer-1'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('404s when the game does not exist', async () => {
    const service = await buildService(null);

    await expect(
      service.verify({ slug: 'missing-game', playerId: '12345678' }, 'customer-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects an unpublished game', async () => {
    const service = await buildService({ ...MLBB, is_published: false });

    await expect(
      service.verify({ gameId: MLBB.id, playerId: '123456789' }, 'customer-1'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a request with neither gameId nor slug', async () => {
    const service = await buildService(MLBB);

    await expect(
      service.verify({ playerId: '12345678' }, 'customer-1'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('PlayersService username lookup', () => {
  const build = (result: Record<string, unknown>) =>
    new PlayersService(supabaseWith(MLBB), { lookup: async () => result } as any);
  const dto = { gameId: MLBB.id, playerId: '123456789' };

  it('returns the real username for the customer to confirm', async () => {
    const result = await build({ status: 'found', username: 'Pro', region: 'BD' }).verify(dto, 'c');
    expect(result).toMatchObject({ verified: true, usernameVerified: true, username: 'Pro', playerRegion: 'BD' });
  });

  it('rejects a player that does not exist', async () => {
    await expect(build({ status: 'not_found', username: null, region: null }).verify(dto, 'c')).rejects.toThrow(/not found/i);
  });

  it('does not claim a username when the lookup is unavailable', async () => {
    const result = await build({ status: 'unavailable', username: null, region: null }).verify(dto, 'c');
    expect(result).toMatchObject({ usernameVerified: false, username: null });
  });
});
