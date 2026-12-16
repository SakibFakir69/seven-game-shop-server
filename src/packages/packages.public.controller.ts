import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { PackagesService } from './packages.service.js';

@Controller('games')
export class PackagesPublicController {
  constructor(private readonly packagesService: PackagesService) {}

  @Get(':gameId/packages')
  list(@Param('gameId', new ParseUUIDPipe()) gameId: string) {
    return this.packagesService.listActiveForGame(gameId);
  }
}
