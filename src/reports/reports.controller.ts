import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { ReportsService } from './reports.service.js';
import { ProfitQueryDto } from './dto/profit-query.dto.js';

@Controller('admin/reports')
@UseGuards(AuthGuard('supabase'), RolesGuard)
@Roles('admin', 'super_admin')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  /**
   * Profit report for delivered orders.
   * GET /admin/reports/profit?from=2026-12-01&to=2026-12-31&gameId=&packageId=
   */
  @Get('profit')
  profit(@Query() query: ProfitQueryDto) {
    return this.reports.profit({
      from: query.from,
      to: query.to,
      gameId: query.gameId,
      packageId: query.packageId,
    });
  }
}
