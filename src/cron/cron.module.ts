import { Module } from '@nestjs/common';

import { OrdersModule } from '../orders/orders.module.js';
import { PricingModule } from '../pricing/pricing.module.js';
import { CronController } from './cron.controller.js';

@Module({
  imports: [PricingModule, OrdersModule],
  controllers: [CronController],
})
export class CronModule {}
