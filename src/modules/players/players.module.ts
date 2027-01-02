import { Module } from '@nestjs/common';
import { PlayersService } from './players.service';
import { PlayersController } from './players.controller';
import { PlayerEditService } from './player-edit.service';
import { PlayerValuationService } from './player-valuation.service';

@Module({
  controllers: [PlayersController],
  providers: [PlayersService, PlayerEditService, PlayerValuationService],
  exports: [PlayersService, PlayerValuationService],
})
export class PlayersModule {}
