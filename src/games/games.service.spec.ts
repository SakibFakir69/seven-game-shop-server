import { createFakeSupabase } from '../testing/fake-supabase.js';
import { Test, TestingModule } from '@nestjs/testing';
import { GamesService } from './games.service.js';
import { SupabaseService } from '../supabase/supabase.service.js';

describe('GamesService', () => {
  let service: GamesService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [GamesService, SupabaseService],
    }).compile();

    service = module.get<GamesService>(GamesService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

describe('GamesService storefront visibility', () => {
  function build(game: Record<string, any>) {
    const db = { games: [{ id: 'g1', ...game }] as Record<string, any>[] };
    return { game: db.games[0], service: new GamesService(createFakeSupabase(db)) };
  }

  it('publishes a game when it is activated', async () => {
    const { game, service } = build({ is_active: false, is_published: false });
    await service.setActive('g1', true);
    expect(game).toMatchObject({ is_active: true, is_published: true });
  });

  it('publishes a game when an edit switches it on', async () => {
    const { game, service } = build({ is_active: false, is_published: false });
    await service.update('g1', { isActive: true });
    expect(game).toMatchObject({ is_active: true, is_published: true });
  });

  it('does not publish an inactive game when an edit does not switch it on', async () => {
    const { game, service } = build({ is_active: false, is_published: false });
    await service.update('g1', { name: 'Renamed' });
    expect(game).toMatchObject({ name: 'Renamed', is_active: false, is_published: false });
  });

  it('keeps active and published together', async () => {
    const { game, service } = build({ is_active: true, is_published: true });
    await service.setActive('g1', false);
    expect(game).toMatchObject({ is_active: false, is_published: false });
    await service.update('g1', { isActive: true });
    expect(game).toMatchObject({ is_active: true, is_published: true });
  });
});
