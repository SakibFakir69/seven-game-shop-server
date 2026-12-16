import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Transform } from 'class-transformer';
import {
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { NotificationsService } from './notifications.service.js';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;
const emptyToNull = ({ value }: { value: unknown }) =>
  value === '' || value === undefined ? null : value;

const TYPES = ['info', 'promo', 'alert', 'maintenance'] as const;
const AUDIENCES = ['all', 'customers', 'admins'] as const;
const CHANNELS = ['in_app', 'email', 'push'] as const;
const STATUSES = ['draft', 'scheduled', 'sent', 'archived'] as const;

class NotificationQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsIn(['all', ...STATUSES])
  status?: string;

  @IsOptional()
  @IsIn(['all', ...TYPES])
  type?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  page?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  limit?: string;
}

class CreateNotificationDto {
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  title!: string;

  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(5000)
  message!: string;

  @IsOptional()
  @IsIn(TYPES)
  type?: (typeof TYPES)[number];

  @IsOptional()
  @IsIn(AUDIENCES)
  audience?: (typeof AUDIENCES)[number];

  @IsOptional()
  @IsIn(CHANNELS)
  channel?: (typeof CHANNELS)[number];

  @IsOptional()
  @IsIn(STATUSES)
  status?: (typeof STATUSES)[number];

  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(2048)
  actionUrl?: string | null;

  @IsOptional()
  @Transform(emptyToNull)
  @IsISO8601()
  scheduledAt?: string | null;
}

class UpdateNotificationDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  title?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(5000)
  message?: string;

  @IsOptional()
  @IsIn(TYPES)
  type?: (typeof TYPES)[number];

  @IsOptional()
  @IsIn(AUDIENCES)
  audience?: (typeof AUDIENCES)[number];

  @IsOptional()
  @IsIn(CHANNELS)
  channel?: (typeof CHANNELS)[number];

  @IsOptional()
  @IsIn(STATUSES)
  status?: (typeof STATUSES)[number];

  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(2048)
  actionUrl?: string | null;

  @IsOptional()
  @Transform(emptyToNull)
  @IsISO8601()
  scheduledAt?: string | null;
}

@Controller('admin/notifications')
@UseGuards(AuthGuard('supabase'), RolesGuard)
@Roles('admin', 'super_admin')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  list(@Query() query: NotificationQueryDto) {
    return this.notifications.list({
      search: query.search,
      status: query.status,
      type: query.type,
      page: query.page === undefined ? undefined : Number(query.page),
      limit: query.limit === undefined ? undefined : Number(query.limit),
    });
  }

  @Post()
  create(@Req() req: any, @Body() dto: CreateNotificationDto) {
    return this.notifications.create(dto, req.user.id);
  }

  @Patch(':id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateNotificationDto,
  ) {
    return this.notifications.update(id, dto);
  }

  @Post(':id/send')
  send(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.notifications.send(id);
  }

  @Delete(':id')
  remove(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.notifications.remove(id);
  }
}
