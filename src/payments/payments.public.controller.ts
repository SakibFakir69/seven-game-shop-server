import { Controller, Get } from '@nestjs/common';
import { PaymentsService } from './payments.service.js';

/** Public payment instructions shown on the checkout page. */
@Controller('payment-accounts')
export class PaymentAccountsPublicController {
  constructor(private readonly payments: PaymentsService) {}

  @Get()
  list() {
    return this.payments.listActive();
  }
}
