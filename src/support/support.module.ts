import { Module } from '@nestjs/common';

import { SupportController } from './support.controller.js';
import { AdminSupportController } from './support.admin.controller.js';
import { SupportService } from './support.service.js';

@Module({
  controllers: [SupportController, AdminSupportController],
  providers: [SupportService],
  exports: [SupportService],
})
export class SupportModule {}
