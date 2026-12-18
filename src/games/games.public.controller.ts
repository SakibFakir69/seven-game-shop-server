
import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
} from '@nestjs/common';

import { GamesService } from './games.service.js';
import { PackagesService } from '../packages/packages.service.js';

@Controller('games')
export class GamesPublicController {
  constructor(
    private readonly gamesService: GamesService,
    private readonly packagesService: PackagesService,
  ) {}

  @Get()
  findAll() {
    return this.gamesService.findActive();
  }

  @Get(':id/packages')
  async findPackages(
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    const data =
      await this.packagesService.listActiveForGame(id);

    return { data };
  }

  @Get(':slug')
  findOne(@Param('slug') slug: string) {
    return this.gamesService.findBySlug(slug);
  }
}
