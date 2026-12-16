import { Module } from '@nestjs/common';

import { PaymentsController } from './payments.controller.js';
import { PaymentAccountsPublicController } from './payments.public.controller.js';
import { PaymentsService } from './payments.service.js';

@Module({
  controllers: [PaymentsController, PaymentAccountsPublicController],
  providers: [PaymentsService],
  exports: [PaymentsService],
})
export class PaymentsModule {}
