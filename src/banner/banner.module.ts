




import { Module } from '@nestjs/common';

import { BannersController } from './banner.controller.js';
import { BannersService } from './banner.service.js';

@Module({
  controllers: [BannersController],
  providers: [BannersService],
  exports: [BannersService],
})
export class BannersModule {}
