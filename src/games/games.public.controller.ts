import { Controller, Get, Param } from '@nestjs/common';

import { GamesService } from './games.service.js';
import { PublicCache } from '../common/public-cache.js';

@Controller('games')
export class GamesPublicController {
  constructor(private readonly gamesService: GamesService) {}

  @Get()
  @PublicCache(60)
  findAll() {
    return this.gamesService.findActive();
  }

  @Get(':slug')
  @PublicCache(30)
  findOne(@Param('slug') slug: string) {
    return this.gamesService.findBySlug(slug);
  }
}
