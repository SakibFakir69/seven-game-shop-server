import { Module } from '@nestjs/common';

import { NotificationsModule } from '../notifications/notifications.module.js';
import { PricingController } from './pricing.controller.js';
import { PricingService } from './pricing.service.js';
import { RechargeGamesClient } from './rechargegames.client.js';
import { RechargeGamesWebhookController } from './rechargegames-webhook.controller.js';
import { SupplierOrdersService } from './supplier-orders.service.js';

@Module({
  imports: [NotificationsModule],
  controllers: [PricingController, RechargeGamesWebhookController],
  providers: [
    RechargeGamesClient,
    PricingService,
    SupplierOrdersService,
  ],
  exports: [RechargeGamesClient, PricingService, SupplierOrdersService],
})
export class PricingModule {}
