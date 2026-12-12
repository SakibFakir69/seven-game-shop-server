import { Body, Controller, Get, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { UsersService } from './users.service.js';

import { UpdateProfileDto } from './dto/update-profile.dto.js';
import { SyncProfileDto } from './dto/sync-profile.dto.js';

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
      metadata.provider_id ?? metadata.sub,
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

  @Get('role')
  getRole(@Req() req: any) {
    return this.usersService.getRole(req.user.id);
  }
}
