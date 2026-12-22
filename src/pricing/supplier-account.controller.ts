import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

import { Roles } from '../auth/roles.decorator.js';
import { RolesGuard } from '../auth/roles.guard.js';
import { SupplierAccountService } from './supplier-account.service.js';

class SupplierOrdersQueryDto {
  @IsOptional()
  @IsIn(['pending', 'delivered', 'failed'])
  status?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;
}

class CompareQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(30)
  days?: number;
}

/** Our RechargeGames account. Everything here is read-only. */
@Controller('admin/supplier')
@UseGuards(AuthGuard('supabase'), RolesGuard)
@Roles('admin', 'super_admin')
export class SupplierAccountController {
  constructor(private readonly account: SupplierAccountService) {}

  /** Balance, `low` warning flag and spending history. */
  @Get('wallet')
  wallet() {
    return this.account.wallet();
  }

  /** RechargeGames balance and monthly supplier cost. */
  @Get('spend')
  spend() {
    return this.account.spend();
  }

  @Get('orders')
  orders(@Query() query: SupplierOrdersQueryDto) {
    return this.account.listOrders(query);
  }

  /** Orders where the shop and the supplier disagree. */
  @Get('compare')
  compare(@Query() query: CompareQueryDto) {
    return this.account.compare(query.days);
  }
}
