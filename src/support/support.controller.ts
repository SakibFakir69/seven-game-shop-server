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

  @Get(':id')
  getOne(
    @Req() req: any,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.support.getMine(req.user.id, id);
  }
}
