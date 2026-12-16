
import { Module } from '@nestjs/common';

import { AdminOrderController } from './admin.controller.js';
import { OrdersModule } from '../orders/orders.module.js';

@Module({
  imports: [OrdersModule],
  controllers: [AdminOrderController],
})
export class AdminModule {}
