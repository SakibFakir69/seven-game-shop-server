import {
  Controller,
  Get,
  Headers,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';

import { ActivityService } from '../common/activity/activity.service.js';
import { OrderService } from '../orders/orders.service.js';
import { PricingService } from '../pricing/pricing.service.js';

/** True when `header` is `Bearer <secret>`, compared in constant time. */
export function bearerMatches(header: string | undefined, secret: string): boolean {
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`, 'utf8');
  const given = Buffer.from(header ?? '', 'utf8');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Scheduled jobs, called by Vercel Cron (see vercel.json). Vercel sends
 * `Authorization: Bearer $CRON_SECRET`; anything else is refused.
 */
@Controller('cron')
export class CronController {
  private readonly logger = new Logger(CronController.name);

  constructor(
    private readonly pricing: PricingService,
    private readonly activity: ActivityService,
    private readonly orders: OrderService,
  ) {}

  /** Daily: refresh prices from RechargeGames, drop old logs, close unpaid orders. */
  @Get('daily')
  async daily(@Headers('authorization') authorization?: string) {
    const secret = (process.env.CRON_SECRET ?? '').trim();
    if (!secret) {
      throw new ServiceUnavailableException('CRON_SECRET is not set on the server');
    }
    if (!bearerMatches(authorization, secret)) {
      throw new UnauthorizedException();
    }

    const purge = await this.activity.purgeOldLogs();
    let sync: unknown = null;
    let syncError: string | null = null;
    try {
      sync = await this.pricing.syncSupplier({}, null);
    } catch (error) {
      syncError = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Scheduled price sync failed: ${syncError}`);
    }
    let unpaid: unknown = null;
    try {
      unpaid = await this.orders.expireUnpaid();
    } catch (error) {
      this.logger.warn(`Expiring unpaid orders failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { purge, sync, syncError, unpaid };
  }
}
