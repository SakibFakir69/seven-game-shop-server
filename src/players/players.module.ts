import { Module } from '@nestjs/common';

import { PlayersController } from './players.controller.js';
import { PlayerLookupService } from './player-lookup.service.js';
import { PlayersService } from './players.service.js';

@Module({
  controllers: [PlayersController],
  providers: [PlayersService, PlayerLookupService],
  exports: [PlayersService],
})
export class PlayersModule {}
