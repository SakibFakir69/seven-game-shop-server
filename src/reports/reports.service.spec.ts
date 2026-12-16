import { Test, TestingModule } from '@nestjs/testing';
import { ReportsService } from './reports.service.js';
import { SupabaseService } from '../supabase/supabase.service.js';

describe('ReportsService', () => {
  let service: ReportsService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [ReportsService, SupabaseService],
    }).compile();

    service = module.get<ReportsService>(ReportsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
