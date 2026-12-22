import {
  Body,
  Controller,
  Get,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

import { ChatImageInterceptor } from './chat-image.js';
import { ChatService } from './chat.service.js';
import { ChatMessagesQueryDto, SendChatMessageDto } from './dto/chat.dto.js';

/** The signed-in customer's one chat with support. */
@Controller('support')
@UseGuards(AuthGuard('supabase'))
export class SupportController {
  constructor(private readonly chat: ChatService) {}

  /** Newest messages; `?before=<id>` for older, `?after=<id>` for new ones. */
  @Get('messages')
  messages(@Req() req: any, @Query() query: ChatMessagesQueryDto) {
    return this.chat.customerMessages(req.user.id, query);
  }

  @Post('messages')
  @UseInterceptors(ChatImageInterceptor)
  send(
    @Req() req: any,
    @Body() dto: SendChatMessageDto,
    @UploadedFile() image?: Express.Multer.File,
  ) {
    return this.chat.sendAsCustomer(req.user.id, dto, image);
  }

  /** For the chat badge. Does not mark anything seen. */
  @Get('unread-count')
  async unread(@Req() req: any) {
    return { unread_count: await this.chat.unreadForCustomer(req.user.id) };
  }
}
