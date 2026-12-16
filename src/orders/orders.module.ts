
import { Module } from '@nestjs/common';

import { OrderService } from './orders.service.js';
import { OrderController } from './orders.controller.js';
import { SupabaseModule } from '../supabase/supabase.module.js';

@Module({
  imports: [SupabaseModule],
  controllers: [OrderController],
  providers: [OrderService],
  exports: [OrderService],
})
export class OrdersModule {}
