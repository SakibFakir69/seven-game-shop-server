import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsOptional, IsString, MaxLength } from 'class-validator';

import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { DashboardService } from './dashboard.service.js';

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
  constructor(private readonly dashboard: DashboardService) {}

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
