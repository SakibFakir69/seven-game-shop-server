import { Module } from '@nestjs/common';

import { PricingModule } from '../pricing/pricing.module.js';
import { CronController } from './cron.controller.js';

@Module({
  imports: [PricingModule],
  controllers: [CronController],
})
export class CronModule {}
