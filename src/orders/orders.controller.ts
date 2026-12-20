import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';

import { AuthGuard } from '@nestjs/passport';
import { IsIn, IsOptional, IsString, Matches } from 'class-validator';

import { OrderService, ORDER_STATUSES } from './orders.service.js';
import { CreateOrderDto } from './dto/create-order.dto.js';
import { SubmitPaymentDto } from './dto/submit-payment.dto.js';

class CustomerOrderQueryDto {
  @IsOptional()
  @IsIn(['all', ...ORDER_STATUSES])
  status?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  page?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  limit?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9._ -]{0,64}$/)
  search?: string;
}

@Controller('orders')
@UseGuards(AuthGuard('supabase'))
export class OrderController {
  constructor(private readonly orders: OrderService) {}

  // Customer creates an order
  @Post()
  create(@Req() req: any, @Body() dto: CreateOrderDto) {
    return this.orders.createPending(dto, req.user.id);
  }

  // Customer's own order history (all statuses, paginated/searchable)
  @Get()
  listMine(@Req() req: any, @Query() query: CustomerOrderQueryDto) {
    return this.orders.listMine(req.user.id, {
      status: query.status,
      page: query.page === undefined ? undefined : Number(query.page),
      limit: query.limit === undefined ? undefined : Number(query.limit),
      search: query.search,
    });
  }

  // Customer submits payment information
  @Post(':id/submit-payment')
  submitPayment(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: any,
    @Body() dto: SubmitPaymentDto,
  ) {
    return this.orders.submitPayment(id, dto, req.user.id);
  }

  // Customer checks their own order
  @Get(':id')
  getOne(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: any,
  ) {
    return this.orders.getCustomerOrder(id, req.user.id);
  }
}
