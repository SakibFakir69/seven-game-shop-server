import { Module } from '@nestjs/common';

import { DashboardController } from './dashboard.controller.js';
import { DashboardService } from './dashboard.service.js';
import { GameAnalyticsService } from './game-analytics.service.js';

@Module({
  controllers: [DashboardController],
  providers: [DashboardService, GameAnalyticsService],
})
export class DashboardModule {}
