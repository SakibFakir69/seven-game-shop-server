import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { PackagesService } from './packages.service.js';
import { PublicCache } from '../common/public-cache.js';

@Controller('games')
export class PackagesPublicController {
  constructor(private readonly packagesService: PackagesService) {}

  @Get(':gameId/packages')
  @PublicCache(30)
  list(@Param('gameId', new ParseUUIDPipe()) gameId: string) {
    return this.packagesService.listActiveForGame(gameId);
  }
}
