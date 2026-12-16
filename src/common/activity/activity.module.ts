import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';

import { ActivityController } from './activity.controller.js';
import { ActivityInterceptor } from './activity.interceptor.js';
import { ActivityService } from './activity.service.js';

@Global()
@Module({
  controllers: [ActivityController],
  providers: [
    ActivityService,
    ActivityInterceptor,
    { provide: APP_INTERCEPTOR, useExisting: ActivityInterceptor },
  ],
  exports: [ActivityService],
})
export class ActivityModule {}
