import { Module } from '@nestjs/common';

import { SettingsController } from './settings.controller.js';
import { SettingsService } from './settings.service.js';
import { StoreStatusController } from './store-status.controller.js';

@Module({
  controllers: [SettingsController, StoreStatusController],
  providers: [SettingsService],
  exports: [SettingsService],
})
export class SettingsModule {}
