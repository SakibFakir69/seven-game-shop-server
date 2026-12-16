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
