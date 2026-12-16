import { Test, TestingModule } from '@nestjs/testing';
import { PinsService } from './pins.service.js';
import { SupabaseService } from '../supabase/supabase.service.js';

describe('PinsService', () => {
  let service: PinsService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PinsService, SupabaseService],
    }).compile();

    service = module.get<PinsService>(PinsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
