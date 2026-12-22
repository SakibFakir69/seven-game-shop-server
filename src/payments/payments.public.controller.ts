import { Controller, Get } from '@nestjs/common';
import { PaymentsService } from './payments.service.js';
import { PublicCache } from '../common/public-cache.js';

/** Public payment instructions shown on the checkout page. */
@Controller('payment-accounts')
export class PaymentAccountsPublicController {
  constructor(private readonly payments: PaymentsService) {}

  @Get()
  @PublicCache(60)
  list() {
    return this.payments.listActive();
  }
}
