import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';

import { AuthGuard } from '@nestjs/passport';

import { OrderService } from './orders.service.js';
import { CreateOrderDto } from './dto/create-order.dto.js';
import { SubmitPaymentDto } from './dto/submit-payment.dto.js';

@Controller('orders')
@UseGuards(AuthGuard('supabase'))
export class OrderController {
  constructor(private readonly orders: OrderService) {}

  // Customer creates an order
  @Post()
  create(@Req() req: any, @Body() dto: CreateOrderDto) {
    return this.orders.createPending(dto, req.user.id);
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
