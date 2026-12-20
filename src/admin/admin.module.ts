import { Module } from '@nestjs/common';

import { AdminOrderController } from './admin.controller.js';
import { OrdersModule } from '../orders/orders.module.js';
import { PricingModule } from '../pricing/pricing.module.js';

@Module({
  imports: [OrdersModule, PricingModule],
  controllers: [AdminOrderController],
})
export class AdminModule {}
