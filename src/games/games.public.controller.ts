import { Controller, Get, Param } from '@nestjs/common';

import { GamesService } from './games.service.js';

@Controller('games')
export class GamesPublicController {
  constructor(private readonly gamesService: GamesService) {}

  @Get()
  findAll() {
    return this.gamesService.findActive();
  }

  @Get(':slug')
  findOne(@Param('slug') slug: string) {
    return this.gamesService.findBySlug(slug);
  }
}
