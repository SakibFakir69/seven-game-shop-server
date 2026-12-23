import { Module } from '@nestjs/common';

import { NotificationsModule } from '../notifications/notifications.module.js';
import { PlayersModule } from '../players/players.module.js';
import { PricingModule } from '../pricing/pricing.module.js';
import { OrderService } from './orders.service.js';
import { OrderController } from './orders.controller.js';
import { SupabaseModule } from '../supabase/supabase.module.js';
import { SettingsModule } from '../settings/settings.module.js';

@Module({
  imports: [SupabaseModule, PricingModule, PlayersModule, NotificationsModule, SettingsModule],
  controllers: [OrderController],
  providers: [OrderService],
  exports: [OrderService],
})
export class OrdersModule {}
