import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

import { Roles } from '../auth/roles.decorator.js';
import { RolesGuard } from '../auth/roles.guard.js';
import { ChatImageInterceptor } from './chat-image.js';
import { ChatService } from './chat.service.js';
import {
  ChatListQueryDto,
  ChatMessagesQueryDto,
  SendChatMessageDto,
} from './dto/chat.dto.js';

/** Support inbox. Chats are addressed by the customer's user ID. */
@Controller('admin/support')
@UseGuards(AuthGuard('supabase'), RolesGuard)
@Roles('admin', 'super_admin')
export class AdminSupportController {
  constructor(private readonly chat: ChatService) {}

  @Get()
  list(@Query() query: ChatListQueryDto) {
    return this.chat.listChats({
      search: query.search,
      unread: query.unread === 'true',
      page: Number(query.page ?? 1),
      limit: Number(query.limit ?? 30),
    });
  }

  /** Number of customers with an unread message. */
  @Get('unread-count')
  async unread() {
    return { unread_count: await this.chat.unreadForAdmin() };
  }

  @Get(':userId/messages')
  messages(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Query() query: ChatMessagesQueryDto,
  ) {
    return this.chat.adminMessages(userId, query);
  }

  /** Reply, or write to a customer first. */
  @Post(':userId/messages')
  @UseInterceptors(ChatImageInterceptor)
  send(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Req() req: any,
    @Body() dto: SendChatMessageDto,
    @UploadedFile() image?: Express.Multer.File,
  ) {
    return this.chat.sendAsAdmin(userId, req.user.id, dto, image);
  }
}
