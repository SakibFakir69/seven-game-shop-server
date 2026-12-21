import {
  Body,
  Controller,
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
import { CustomersService } from './customers.service.js';
import { CUSTOMER_STATUSES } from './dto/update-customer-status.dto.js';
import { UpdateCustomerStatusDto } from './dto/update-customer-status.dto.js';

class CustomerQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsIn(['all', ...CUSTOMER_STATUSES])
  status?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  includeDeleted?: 'true' | 'false';

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  page?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  limit?: string;
}

class CustomerPageQueryDto {
  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  page?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  limit?: string;
}

@Controller('admin/customers')
@UseGuards(AuthGuard('supabase'), RolesGuard)
@Roles('admin', 'super_admin')
export class CustomersController {
  constructor(private readonly customers: CustomersService) {}

  /** List/search customers. ?search=&status=&includeDeleted=&page=&limit= */
  @Get()
  list(@Query() query: CustomerQueryDto) {
    return this.customers.list({
      search: query.search,
      status: query.status,
      includeDeleted: query.includeDeleted === 'true',
      page: query.page === undefined ? undefined : Number(query.page),
      limit: query.limit === undefined ? undefined : Number(query.limit),
    });
  }

  /** Customer profile with order/support stats. */
  @Get(':id')
  detail(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.customers.getOne(id);
  }

  /** Customer order history. */
  @Get(':id/orders')
  orders(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: CustomerPageQueryDto,
  ) {
    return this.customers.listOrders(
      id,
      query.page === undefined ? undefined : Number(query.page),
      query.limit === undefined ? undefined : Number(query.limit),
    );
  }

  /** Customer support history. */
  @Get(':id/support')
  support(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: CustomerPageQueryDto,
  ) {
    return this.customers.listSupport(
      id,
      query.page === undefined ? undefined : Number(query.page),
      query.limit === undefined ? undefined : Number(query.limit),
    );
  }

  /** Update account status (active / blocked / suspended). */
  @Patch(':id/status')
  setStatus(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateCustomerStatusDto,
  ) {
    return this.customers.setStatus(id, dto.status);
  }

  @Post(':id/block')
  block(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.customers.setStatus(id, 'suspended');
  }

  @Post(':id/activate')
  activate(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.customers.setStatus(id, 'active');
  }

  @Post(':id/suspend')
  suspend(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.customers.setStatus(id, 'suspended');
  }
}
