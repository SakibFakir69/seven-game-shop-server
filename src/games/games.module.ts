import { Module } from '@nestjs/common';

import { GamesController } from './games.controller.js';
import { GamesPublicController } from './games.public.controller.js';
import { GamesService } from './games.service.js';
import { PackagesService } from '../packages/packages.service.js';

@Module({
  imports:[PackagesService],
  controllers: [GamesController, GamesPublicController],
  providers: [GamesService],
  exports: [GamesService],
})
export class GamesModule {}
