import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { AuthGuard } from '@nestjs/passport';

import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { SupportService } from './support.service.js';
import { ReplyTicketDto, TICKET_STATUSES } from './dto/reply-ticket.dto.js';
import { ThreadQueryDto } from './dto/thread-query.dto.js';
import { UpdateTicketStatusDto } from './dto/update-ticket-status.dto.js';

class AdminSupportQueryDto {
  @IsOptional()
  @IsIn(['all', ...TICKET_STATUSES])
  status?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  page?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  limit?: string;
}

@Controller('admin/support')
@UseGuards(AuthGuard('supabase'), RolesGuard)
@Roles('admin', 'super_admin')
export class AdminSupportController {
  constructor(private readonly support: SupportService) {}

  /** List/search support tickets. ?status=&search=&page=&limit= */
  @Get()
  list(@Query() query: AdminSupportQueryDto) {
    return this.support.list({
      status: query.status,
      search: query.search,
      page: query.page === undefined ? undefined : Number(query.page),
      limit: query.limit === undefined ? undefined : Number(query.limit),
    });
  }

  /** Tickets with a customer message no admin has opened. */
  @Get('unread-count')
  async unread() {
    return { unread_count: await this.support.unreadForAdmin() };
  }

  @Get(':id')
  detail(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.support.get(id);
  }

  /** Chat thread for a ticket (admin view). */
  @Get(':id/messages')
  listMessages(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: ThreadQueryDto,
  ) {
    return this.support.listMessagesAdmin(id, query.after);
  }

  /** Reply to a ticket. Keeps the chat in progress unless a status is given. */
  @Post(':id/reply')
  reply(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: any,
    @Body() dto: ReplyTicketDto,
  ) {
    return this.support.reply(id, req.user.id, dto);
  }

  @Patch(':id/status')
  setStatus(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateTicketStatusDto,
  ) {
    return this.support.setStatus(id, dto.status);
  }
}
