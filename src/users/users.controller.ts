import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { UsersService } from './users.service.js';

import { UpdateProfileDto } from './dto/update-profile.dto.js';
import { SyncProfileDto } from './dto/sync-profile.dto.js';
import { AddGameDto } from './dto/add-game.dto.js';
import { UpdateSettingsDto } from './dto/update-settings.dto.js';

@UseGuards(AuthGuard('supabase'))
@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) { }

  @Get('me')
  getProfile(@Req() req: any) {
    return this.usersService.getProfile(req.user.id);
  }

  @Post('sync')
  syncProfile(@Req() req: any, @Body() dto: SyncProfileDto) {
    const metadata = req.user.user_metadata ?? {};

    return this.usersService.syncProfile(
      req.user.id,
      req.user.email,
      metadata.full_name ?? metadata.name,
      metadata.avatar_url ?? metadata.picture,
      dto.terms_accepted,
      dto.terms_accepted_at,
    );
  }

  @Post('me')
  updateProfile(@Req() req: any, @Body() dto: UpdateProfileDto) {
    return this.usersService.updateProfile(req.user.id, dto);
  }

  /** The customer's saved games + games inferred from their order history. */
  @Get('me/games')
  listGames(@Req() req: any) {
    return this.usersService.listGames(req.user.id);
  }

  @Post('me/games')
  addGame(@Req() req: any, @Body() dto: AddGameDto) {
    return this.usersService.addGame(req.user.id, dto.gameId);
  }

  @Delete('me/games/:gameId')
  removeGame(@Req() req: any, @Param('gameId', new ParseUUIDPipe()) gameId: string) {
    return this.usersService.removeGame(req.user.id, gameId);
  }

  /** Persisted notification preferences. */
  @Get('me/settings')
  getSettings(@Req() req: any) {
    return this.usersService.getSettings(req.user.id);
  }

  @Post('me/settings')
  saveSettings(@Req() req: any, @Body() dto: UpdateSettingsDto) {
    return this.usersService.saveSettings(req.user.id, dto);
  }

  /** Revoke every refresh token this customer holds (all devices). */
  @Post('me/sessions/revoke')
  revokeSessions(@Req() req: any) {
    const header = String(req.headers?.authorization ?? '');
    const accessToken = header.startsWith('Bearer ') ? header.slice(7) : '';
    return this.usersService.revokeAllSessions(accessToken);
  }

  @Get('role')
  getRole(@Req() req: any) {
    return this.usersService.getRole(req.user.id);
  }
}
