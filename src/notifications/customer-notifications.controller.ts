import {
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
import { IsOptional, IsString, Matches } from 'class-validator';

import { NotificationsService } from './notifications.service.js';

class InboxQueryDto {
  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  page?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  limit?: string;
}

/**
 * Customer-facing in-app inbox. Kept separate from the admin controller so the
 * admin console keeps its `admin/notifications` prefix and role guard while any
 * signed-in customer can read broadcasts aimed at them.
 */
@Controller('notifications')
@UseGuards(AuthGuard('supabase'))
export class CustomerNotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  list(@Req() req: any, @Query() query: InboxQueryDto) {
    return this.notifications.listForCustomer(
      req.user.id,
      query.page === undefined ? 1 : Number(query.page),
      query.limit === undefined ? 20 : Number(query.limit),
    );
  }

  @Get('unread-count')
  async unread(@Req() req: any) {
    return { unread_count: await this.notifications.unreadCountFor(req.user.id) };
  }

  @Post(':id/read')
  readOne(@Req() req: any, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.notifications.markRead(req.user.id, id);
  }

  @Post('read-all')
  readAll(@Req() req: any) {
    return this.notifications.markAllRead(req.user.id);
  }
}
