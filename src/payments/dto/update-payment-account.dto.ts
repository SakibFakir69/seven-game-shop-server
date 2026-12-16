import { PartialType } from '@nestjs/mapped-types';
import { CreatePaymentAccountDto } from './create-payment-account.dto.js';

export class UpdatePaymentAccountDto extends PartialType(
  CreatePaymentAccountDto,
) {}
