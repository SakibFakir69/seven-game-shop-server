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
import {
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { AuthGuard } from '@nestjs/passport';

import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { OrderService } from '../orders/orders.service.js';
import { SupplierOrdersService } from '../pricing/supplier-orders.service.js';

export class SupplierCheckDto {
  /** Admin checked the supplier panel; skips the double top-up protection. */
  @IsOptional()
  @IsBoolean()
  supplierChecked?: boolean;
}

export class OrderActionDto extends SupplierCheckDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class OrderRefundDto extends SupplierCheckDto {
  /** Defaults to the full paid amount. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  amount?: number;

  /** bKash/Nagad/bank transaction ID of the refund. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;
}

export class OrderListQueryDto {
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
  @IsIn(['none', 'pending', 'refunded'])
  refundStatus?: 'none' | 'pending' | 'refunded';

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  page?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  limit?: string;
}

@Controller('admin/orders')
@UseGuards(AuthGuard('supabase'), RolesGuard)
@Roles('admin')
export class AdminOrderController {
  constructor(
    private readonly orders: OrderService,
    private readonly supplierOrders: SupplierOrdersService,
  ) {}

  /**
   * Orders list.
   * ?status=pending|submitted|confirmed|delivered|failed|rejected|all
   * &search=<order number | player UID | trxId | order UUID>
   * &paymentMethod=bkash|nagad|bank&refundStatus=none|pending|refunded&page=1&limit=20
   */
  @Get()
  list(@Query() query: OrderListQueryDto) {
    return this.orders.listByStatus({
      status: query.status,
      search: query.search,
      paymentMethod: query.paymentMethod,
      refundStatus: query.refundStatus,
      page: query.page === undefined ? undefined : Number(query.page),
      limit: query.limit === undefined ? undefined : Number(query.limit),
    });
  }

  /** Full order detail with customer, game and package information. */
  @Get(':id')
  detail(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.orders.getAdminOrder(id);
  }

  /** Complete audit trail for an order. */
  @Get(':id/history')
  history(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.orders.getHistory(id);
  }

  /** Payment-only history + current payment fields (payment status history). */
  @Get(':id/payment-history')
  paymentHistory(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.orders.getPaymentHistory(id);
  }

  /** Admin checks the trxId against bKash/Nagad statement and confirms payment. */
  @Post(':id/confirm')
  confirm(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: any,
  ) {
    return this.orders.confirm(id, req.user.id);
  }

  /** Payment is fake/wrong — reject, no top-up happens. */
  @Post(':id/reject')
  reject(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: any,
    @Body() body: OrderActionDto,
  ) {
    // Actor identity must come from the verified JWT, never from the body.
    return this.orders.reject(id, req.user.id, body.reason);
  }

  /** Admin has manually topped up the player's account -> mark delivered. */
  @Post(':id/deliver')
  deliver(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: any,
    @Body() body?: SupplierCheckDto,
  ) {
    return this.orders.markDelivered(id, req.user.id, {
      supplierChecked: body?.supplierChecked,
    });
  }

  /** Submit (or safely retry) the confirmed order to the supplier for auto top-up. */
  @Post(':id/submit-supplier')
  submitSupplier(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: any,
  ) {
    return this.supplierOrders.submitForOrder(id, req.user.id);
  }

  /** Pull the latest supplier status (webhook safety net). */
  @Post(':id/supplier-sync')
  syncSupplier(@Param('id', new ParseUUIDPipe()) id: string, @Req() req: any) {
    return this.supplierOrders.syncOrderStatus(id, req.user.id);
  }

  /** Admin couldn't complete the manual top-up. */
  @Post(':id/fail')
  fail(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: any,
    @Body() body: OrderActionDto,
  ) {
    return this.orders.markFailed(id, req.user.id, body?.reason, {
      supplierChecked: body?.supplierChecked,
    });
  }

  /** Send a failed order to the supplier again (only if the old one failed). */
  @Post(':id/retry-supplier')
  retrySupplier(@Param('id', new ParseUUIDPipe()) id: string, @Req() req: any) {
    return this.supplierOrders.retryFailedOrder(id, req.user.id);
  }

  /** Record that a failed order's money was sent back to the customer. */
  @Post(':id/refund')
  refund(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: any,
    @Body() body: OrderRefundDto,
  ) {
    return this.orders.markRefunded(id, req.user.id, body);
  }
}
