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
import { IsIn, IsOptional, IsString, Matches } from 'class-validator';
import { AuthGuard } from '@nestjs/passport';

import { SupportService } from './support.service.js';
import { CreateTicketDto } from './dto/create-ticket.dto.js';
import { SendMessageDto } from './dto/send-message.dto.js';
import { ThreadQueryDto } from './dto/thread-query.dto.js';
import { TICKET_STATUSES } from './dto/reply-ticket.dto.js';

class SupportQueryDto {
  @IsOptional()
  @IsIn(['all', ...TICKET_STATUSES])
  status?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  page?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  limit?: string;
}

@Controller('support')
@UseGuards(AuthGuard('supabase'))
export class SupportController {
  constructor(private readonly support: SupportService) {}

  @Post()
  create(@Req() req: any, @Body() dto: CreateTicketDto) {
    return this.support.create(req.user.id, dto);
  }

  @Get()
  list(@Req() req: any, @Query() query: SupportQueryDto) {
    return this.support.listMine(req.user.id, {
      status: query.status,
      page: query.page === undefined ? undefined : Number(query.page),
      limit: query.limit === undefined ? undefined : Number(query.limit),
    });
  }

  /** Tickets with a support reply the customer has not opened. */
  @Get('unread-count')
  async unread(@Req() req: any) {
    return { unread_count: await this.support.unreadForCustomer(req.user.id) };
  }

  /** Chat thread for one of the customer's tickets. */
  @Get(':id/messages')
  listMessages(
    @Req() req: any,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: ThreadQueryDto,
  ) {
    return this.support.listMessages(req.user.id, id, query.after);
  }

  /** Customer continues the conversation (reopens resolved/closed tickets). */
  @Post(':id/messages')
  sendMessage(
    @Req() req: any,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: SendMessageDto,
  ) {
    return this.support.sendMessage(req.user.id, id, dto.body);
  }

  @Get(':id')
  getOne(
    @Req() req: any,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.support.getMine(req.user.id, id);
  }
}
