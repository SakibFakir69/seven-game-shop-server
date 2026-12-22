
import { Module } from '@nestjs/common';

import { GamesController } from './games.controller.js';
import { GamesPublicController } from './games.public.controller.js';
import { GamesService } from './games.service.js';
import { PackagesModule } from '../packages/packages.module.js';
import { PricingModule } from '../pricing/pricing.module.js';

@Module({
  imports: [PackagesModule, PricingModule],
  controllers: [
    GamesController,
    GamesPublicController,
  ],
  providers: [GamesService],
  exports: [GamesService],
})
export class GamesModule {}
