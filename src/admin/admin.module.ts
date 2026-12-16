
import { Module } from '@nestjs/common';

import { AdminOrderController } from './admin.controller.js';
import { OrderModule } from '../orders/orders.module.js';

@Module({
  imports: [OrderModule],
  controllers: [AdminOrderController],
})
export class AdminModule {}
