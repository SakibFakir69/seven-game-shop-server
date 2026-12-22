import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { DashboardService } from './dashboard.service.js';
import { ANALYTICS_DAYS, GameAnalyticsService } from './game-analytics.service.js';

class DashboardQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(30)
  range?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  from?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  to?: string;
}

class GameAnalyticsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsIn([...ANALYTICS_DAYS])
  days?: number;

  @IsOptional()
  @IsUUID()
  gameId?: string;
}

class SearchQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  q?: string;
}

@Controller('admin')
@UseGuards(AuthGuard('supabase'), RolesGuard)
@Roles('admin', 'super_admin')
export class DashboardController {
  constructor(
    private readonly dashboard: DashboardService,
    private readonly analytics: GameAnalyticsService,
  ) {}

  /** Sales per game and best-selling products, last 7 / 15 / 30 days. */
  @Get('analytics/games')
  gameAnalytics(@Query() query: GameAnalyticsQueryDto) {
    return this.analytics.gameSales({ days: query.days, gameId: query.gameId });
  }

  @Get('dashboard')
  overview(@Query() query: DashboardQueryDto) {
    return this.dashboard.overview({
      range: query.range,
      from: query.from,
      to: query.to,
    });
  }

  @Get('nav')
  nav() {
    return this.dashboard.navCounts();
  }

  @Get('search')
  search(@Query() query: SearchQueryDto) {
    return this.dashboard.search(query.q ?? '');
  }
}
