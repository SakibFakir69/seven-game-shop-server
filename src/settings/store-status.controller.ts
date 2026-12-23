import { Controller, Get } from '@nestjs/common';

import { PublicCache } from '../common/public-cache.js';
import { SettingsService } from './settings.service.js';

/** Public: whether the shop is taking orders right now. */
@Controller('store')
export class StoreStatusController {
  constructor(private readonly settings: SettingsService) {}

  @Get('status')
  @PublicCache(15)
  status() {
    return this.settings.storeStatus();
  }
}
