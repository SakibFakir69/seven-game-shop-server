import { Module } from '@nestjs/common';

import { NotificationsModule } from '../notifications/notifications.module.js';
import { SupportController } from './support.controller.js';
import { AdminSupportController } from './support.admin.controller.js';
import { ChatService } from './chat.service.js';

@Module({
  imports: [NotificationsModule],
  controllers: [SupportController, AdminSupportController],
  providers: [ChatService],
})
export class SupportModule {}
