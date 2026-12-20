import { Module } from '@nestjs/common';

import { PricingModule } from '../pricing/pricing.module.js';
import { OrderService } from './orders.service.js';
import { OrderController } from './orders.controller.js';
import { SupabaseModule } from '../supabase/supabase.module.js';

@Module({
  imports: [SupabaseModule, PricingModule],
  controllers: [OrderController],
  providers: [OrderService],
  exports: [OrderService],
})
export class OrdersModule {}
