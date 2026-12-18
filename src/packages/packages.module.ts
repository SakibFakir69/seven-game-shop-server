
import { Module } from '@nestjs/common';

import { PackagesController } from './packages.controller.js';
import { PackagesPublicController } from './packages.public.controller.js';
import { PackagesService } from './packages.service.js';

@Module({
  controllers: [
    PackagesController,
    PackagesPublicController,
  ],
  providers: [PackagesService],
  exports: [PackagesService],
})
export class PackagesModule {}
