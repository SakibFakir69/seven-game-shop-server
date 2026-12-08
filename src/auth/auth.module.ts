import { Module } from '@nestjs/common';
import { AuthService } from './auth.service.js';
import { AuthController } from './auth.controller.js';
import { PassportModule } from '@nestjs/passport';
import { SupabaseStrategy } from '../supabase/supabase.strategy.js';
@Module({
  imports:[PassportModule],
  controllers: [AuthController],
  providers: [AuthService,SupabaseStrategy],
  exports: [PassportModule],
})
export class AuthModule {}
