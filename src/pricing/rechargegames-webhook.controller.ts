import {
  Controller,
  Headers,
  HttpCode,
  Post,
  Req,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';

import { SupplierOrdersService } from './supplier-orders.service.js';

/**
 * RechargeGames webhook receiver. No auth guard: requests are authenticated by
 * the Standard Webhooks HMAC signature over the raw request body.
 */
@Controller('webhooks')
export class RechargeGamesWebhookController {
  constructor(private readonly supplierOrders: SupplierOrdersService) {}

  @Post('rechargegames')
  @HttpCode(200)
  handle(
    @Req() req: RawBodyRequest<Request>,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const rawBuffer: Buffer | undefined = req.rawBody;
    let rawBody: string;
    if (rawBuffer && Buffer.isBuffer(rawBuffer)) {
      rawBody = rawBuffer.toString('utf8');
    } else if (Buffer.isBuffer(req.body)) {
      rawBody = (req.body as Buffer).toString('utf8');
    } else if (typeof req.body === 'string') {
      rawBody = req.body;
    } else {
      // Fallback only when raw body capture is unavailable; signature
      // verification will still protect against forged payloads.
      rawBody = JSON.stringify(req.body ?? {});
    }
    return this.supplierOrders.handleWebhook(rawBody, headers);
  }
}
