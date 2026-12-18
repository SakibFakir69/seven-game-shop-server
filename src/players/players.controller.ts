import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

import { PlayersService } from './players.service.js';
import { VerifyPlayerDto } from './dto/verify-player.dto.js';

/** Customer-facing player (UID) verification used by the checkout flow. */
@Controller('players')
@UseGuards(AuthGuard('supabase'))
export class PlayersController {
  constructor(private readonly players: PlayersService) {}

  @Post('verify')
  verify(@Req() req: any, @Body() dto: VerifyPlayerDto) {
    return this.players.verify(dto, req.user.id);
  }
}
