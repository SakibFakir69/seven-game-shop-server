import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { AuthGuard } from '@nestjs/passport';

import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { PaymentsService } from './payments.service.js';
import { CreatePaymentAccountDto } from './dto/create-payment-account.dto.js';
import { UpdatePaymentAccountDto } from './dto/update-payment-account.dto.js';
import { ReorderPaymentAccountsDto } from './dto/reorder-payment-accounts.dto.js';

class PaymentAccountsQueryDto {
  @IsOptional()
  @IsIn(['bkash', 'nagad', 'bank'])
  method?: 'bkash' | 'nagad' | 'bank';

  @IsOptional()
  @IsIn(['true', 'false'])
  isActive?: 'true' | 'false';
}

class TransactionQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(30)
  status?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsIn(['bkash', 'nagad', 'bank'])
  paymentMethod?: 'bkash' | 'nagad' | 'bank';

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  page?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  limit?: string;
}

class CheckTrxQueryDto {
  @IsString()
  @MaxLength(100)
  trxId!: string;
}

@Controller('admin/payments')
@UseGuards(AuthGuard('supabase'), RolesGuard)
@Roles('admin', 'super_admin')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  // -------------------------------------------------------------------------
  // Receiving numbers (bKash / Nagad)
  // -------------------------------------------------------------------------

  @Get('accounts')
  listAccounts(@Query() query: PaymentAccountsQueryDto) {
    return this.payments.findAll({
      method: query.method,
      isActive:
        query.isActive === undefined ? undefined : query.isActive === 'true',
    });
  }

  @Post('accounts')
  createAccount(@Body() dto: CreatePaymentAccountDto) {
    return this.payments.create(dto);
  }

  @Post('accounts/reorder')
  reorderAccounts(@Body() dto: ReorderPaymentAccountsDto) {
    return this.payments.reorder(dto.items);
  }

  @Get('accounts/:id')
  getAccount(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.payments.findOne(id);
  }

  @Patch('accounts/:id')
  updateAccount(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdatePaymentAccountDto,
  ) {
    return this.payments.update(id, dto);
  }

  @Post('accounts/:id/activate')
  activateAccount(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.payments.setActive(id, true);
  }

  @Post('accounts/:id/deactivate')
  deactivateAccount(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.payments.setActive(id, false);
  }

  @Delete('accounts/:id')
  removeAccount(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.payments.remove(id);
  }

  // -------------------------------------------------------------------------
  // Transaction verification / payment history
  // -------------------------------------------------------------------------

  /** Verify a transaction ID: returns the matching order if it was used. */
  @Get('check-trx')
  checkTrx(@Query() query: CheckTrxQueryDto) {
    return this.payments.checkTrx(query.trxId);
  }

  /** Any repeated trxIds (defence in depth on top of the DB unique index). */
  @Get('duplicates')
  duplicates() {
    return this.payments.findDuplicateTransactions();
  }

  /** Payment transactions with status/search/method filters. */
  @Get('transactions')
  transactions(@Query() query: TransactionQueryDto) {
    return this.payments.listTransactions({
      status: query.status,
      search: query.search,
      paymentMethod: query.paymentMethod,
      page: query.page === undefined ? undefined : Number(query.page),
      limit: query.limit === undefined ? undefined : Number(query.limit),
    });
  }
}
